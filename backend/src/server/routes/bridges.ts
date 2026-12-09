import { Elysia } from "elysia";
import type { HostPowerManager } from "../../hosts/power-manager";
import type { CursorLockMode, CursorTargetScreen } from "../../kvm";
import { sendLanWolPacket } from "../../remote-primary";
import type { AppContext } from "../context";
import { invalidateBridgeProbeCaches } from "../state-probe-cache";
import { handleKvmSwapLayout } from "./bridges-swap";

type BridgeRouteContext = AppContext & { powerManager?: HostPowerManager };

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
      ? await kvm.getStatus(config.split, config.modules.kvmProvider, config.peerRelay)
      : await kvm.getStatus(config.split, undefined, config.peerRelay);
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
  invalidateBridgeProbeCaches(ctx.runtime);
  emitEvent("kvm_changed", { action: "start", kvm: status });
  return { ...res, kvm: status, durationMs };
}

async function handleKvmStop(ctx: AppContext, set: { status?: number | string }) {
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
      ? await kvm.getStatus(config.split, config.modules.kvmProvider, config.peerRelay)
      : await kvm.getStatus(config.split, undefined, config.peerRelay);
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
  if (!res.ok) set.status = 502;
  invalidateBridgeProbeCaches(ctx.runtime);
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
  const status = await audio.getStatus(config.audio, config.peerRelay);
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
  invalidateBridgeProbeCaches(ctx.runtime);
  emitEvent("audio_changed", { action: "start", direction: res.direction ?? status.direction, audio: status });
  return { ...res, audio: status, durationMs };
}

async function handleAudioStop(ctx: AppContext, set: { status?: number | string }) {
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
  const status = await audio.getStatus(config.audio, config.peerRelay);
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
  if (!res.ok) set.status = 502;
  invalidateBridgeProbeCaches(ctx.runtime);
  emitEvent("audio_changed", { action: "stop", audio: status });
  return { ...res, audio: status, durationMs };
}

async function handleWorkflowStopAll(ctx: AppContext, set: { status?: number | string }) {
  const { kvm, audio, store, logger, emitEvent, emitProgress } = ctx;
  const startedAt = Date.now();
  const config = store.read();
  const providerOpt =
    config.modules.kvmProvider !== "deskflow" ? { provider: config.modules.kvmProvider } : {};
  emitProgress("workflow:stop-all", "stopping_bridges", startedAt);
  const [kvmRes, audioRes] = await Promise.all([
    kvm.stop(config.split, {
      manual: true,
      windowsSshAlias: config.audio.windowsSshAlias,
      peerRelay: config.peerRelay,
      ...providerOpt,
    }),
    audio.stop(config.audio, { manual: true, peerRelay: config.peerRelay }),
  ]);
  const [kvmStatus, audioStatus] = await Promise.all([
    config.modules.kvmProvider !== "deskflow"
      ? kvm.getStatus(config.split, config.modules.kvmProvider, config.peerRelay)
      : kvm.getStatus(config.split, undefined, config.peerRelay),
    audio.getStatus(config.audio, config.peerRelay),
  ]);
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
  if (!ok) set.status = 502;
  invalidateBridgeProbeCaches(ctx.runtime);
  emitEvent("kvm_changed", { action: "stop", kvm: kvmStatus });
  emitEvent("audio_changed", { action: "stop", audio: audioStatus });
  return { ok, kvm: kvmStatus, audio: audioStatus, durationMs };
}

async function handleWindowsWake(
  ctx: BridgeRouteContext,
  request: Request,
  server: Parameters<AppContext["resolvePeerIp"]>[1],
  set: { status?: number | string; headers: Record<string, string | number | string[] | undefined> }
) {
  const { ddc, kvm, store, logger } = ctx;
  const startedAt = Date.now();
  const cfg = store.read();
  const peerHost =
    cfg.hosts.find((h) => h.role === "peer" && h.wolMac) ?? cfg.hosts.find((h) => h.wolMac);
  if (ctx.powerManager && peerHost) {
    const clientIp = ctx.auth.extractClientIp(request, ctx.resolvePeerIp(request, server));
    const res = await ctx.powerManager.wakeHost(peerHost.id, { wait: false, clientIp });
    if (res.rateLimited) {
      set.status = 429;
      set.headers["Retry-After"] = String(res.retryAfterSec ?? 60);
    } else if (!res.ok) {
      set.status = res.error === "wol_mac_not_configured" ? 400 : 502;
    }
    return { ...res, via: res.via === "panedeck-hw" ? "panedeck-hw-wol" : res.via };
  }
  const res = await kvm.wakeWindows({ mac: peerHost?.wolMac, broadcast: peerHost?.broadcastIp, ddc });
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

async function handlePrimaryWake(
  ctx: BridgeRouteContext,
  request: Request,
  server: Parameters<AppContext["resolvePeerIp"]>[1],
  set: { status?: number | string; headers: Record<string, string | number | string[] | undefined> }
) {
  const { store, logger } = ctx;
  const startedAt = Date.now();
  const cfg = store.read();
  const primaryHost = cfg.hosts.find((h) => h.role === "primary" && h.wolMac);
  if (!primaryHost?.wolMac) {
    set.status = 400;
    return { ok: false as const, via: "none", error: "primary_wol_mac_not_configured", durationMs: 0 };
  }
  if (ctx.powerManager) {
    const clientIp = ctx.auth.extractClientIp(request, ctx.resolvePeerIp(request, server));
    const res = await ctx.powerManager.wakeHost(primaryHost.id, { wait: false, clientIp });
    if (res.rateLimited) {
      set.status = 429;
      set.headers["Retry-After"] = String(res.retryAfterSec ?? 60);
    } else if (!res.ok) {
      set.status = 502;
    }
    return { ...res, via: res.via === "panedeck-hw" ? "panedeck-hw-wol" : res.via };
  }
  const res = await sendLanWolPacket(primaryHost.wolMac, primaryHost.broadcastIp ? [primaryHost.broadcastIp] : []);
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

export function createBridgeRoutes(ctx: BridgeRouteContext) {
  const { kvm, audio, store } = ctx;
  return new Elysia({ prefix: "/api" })
    .get("/kvm/status", async () => {
      const config = store.read();
      const st =
        config.modules.kvmProvider !== "deskflow"
          ? await kvm.getStatus(config.split, config.modules.kvmProvider, config.peerRelay)
          : await kvm.getStatus(config.split, undefined, config.peerRelay);
      return { ok: true as const, kvm: { ...st, provider: st.provider ?? config.modules.kvmProvider } };
    })
    .post("/kvm/start", ({ set }) => handleKvmStart(ctx, set))
    .post("/kvm/stop", ({ set }) => handleKvmStop(ctx, set))
    .get("/audio/status", async () => {
      const config = store.read();
      return { ok: true as const, audio: await audio.getStatus(config.audio, config.peerRelay) };
    })
    .post("/audio/start", ({ set }) => handleAudioStart(ctx, set))
    .post("/audio/stop", ({ set }) => handleAudioStop(ctx, set))
    .post("/workflow/stop-all", ({ set }) => handleWorkflowStopAll(ctx, set))
    .post("/kvm/swap-layout", ({ body, set }) => {
      const rec = body && typeof body === "object" ? (body as { layoutOnly?: unknown }) : undefined;
      return handleKvmSwapLayout(ctx, set, { layoutOnly: rec?.layoutOnly === true });
    })
    .post("/kvm/cursor-lock", async ({ body, set }) => {
      const rec = body && typeof body === "object" ? (body as { mode?: unknown; target?: unknown }) : {};
      const targetRaw = rec.target === undefined ? "current" : rec.target;
      if (targetRaw !== "current" && targetRaw !== "mac" && targetRaw !== "windows") {
        set.status = 400;
        return { ok: false as const, error: "invalid_cursor_lock_target" };
      }
      const modeRaw = rec.mode === undefined && targetRaw !== "current" ? "keep" : rec.mode;
      if (
        modeRaw !== "on" &&
        modeRaw !== "off" &&
        modeRaw !== "toggle" &&
        modeRaw !== "auto" &&
        modeRaw !== "keep"
      ) {
        set.status = 400;
        return { ok: false as const, error: "invalid_cursor_lock_mode" };
      }
      if (!kvm.setCursorLock) {
        set.status = 501;
        return { ok: false as const, error: "cursor_lock_unsupported" };
      }
      const mode = modeRaw as CursorLockMode;
      const target = targetRaw as CursorTargetScreen;
      const startedAt = Date.now();
      const config = store.read();
      const res = await kvm.setCursorLock(mode, config.split, config.peerRelay, target);
      if (!res.ok) set.status = 502;
      invalidateBridgeProbeCaches(ctx.runtime);
      const kvmStatus =
        config.modules.kvmProvider !== "deskflow"
          ? await kvm.getStatus(config.split, config.modules.kvmProvider, config.peerRelay)
          : await kvm.getStatus(config.split, undefined, config.peerRelay);
      const durationMs = Date.now() - startedAt;
      const activeScreen = res.gameLock?.activeScreen ?? kvmStatus.gameLock?.activeScreen ?? null;
      const lockedScreen = res.gameLock?.lockedScreen ?? kvmStatus.gameLock?.lockedScreen ?? null;
      const lockedNow = Boolean(res.gameLock?.locked ?? kvmStatus.gameLock?.locked);
      ctx.logger.record({
        level: res.ok ? "info" : "warn",
        category: "kvm",
        action: "kvm.cursor_lock",
        ok: res.ok,
        durationMs,
        message: res.ok
          ? `KVM cursor ${lockedNow ? "locked" : "unlocked"} (mode=${mode}, target=${target}${activeScreen ? `, screen=${activeScreen}` : ""})`
          : `KVM cursor lock failed (mode=${mode}, target=${target}): ${res.error ?? "cursor_lock_failed"}`,
        meta: {
          mode,
          target,
          activeScreen,
          lockedScreen,
          locked: lockedNow,
          manualOverride: res.gameLock?.manualOverride ?? kvmStatus.gameLock?.manualOverride ?? null,
          ...(res.error ? { error: res.error } : {}),
        },
      });
      ctx.emitEvent("kvm_changed", { action: "cursor_lock", mode, target, kvm: kvmStatus });
      ctx.emitEvent("state_changed", { reason: "kvm_cursor_lock", mode, target });
      return {
        ok: res.ok,
        gameLock: res.gameLock,
        kvm: { ...kvmStatus, provider: kvmStatus.provider ?? config.modules.kvmProvider },
        ...(res.error ? { error: res.error } : {}),
      };
    })
    .post("/windows/wake", ({ request, server, set }) => handleWindowsWake(ctx, request, server, set))
    .post("/primary/wake", ({ request, server, set }) => handlePrimaryWake(ctx, request, server, set));
}
