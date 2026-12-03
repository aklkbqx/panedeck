import { Elysia, t } from "elysia";
import { normalizeAllowedPeerUrl, redactConfig, sanitizeVidPid } from "../../config";
import { checkPeerHealth } from "../../ddc";
import type { AppContext } from "../context";
import { withPhase1Lock } from "../mode/concurrency";
import {
  getProbeCache,
  invalidateBridgeProbeCaches,
  invalidateStateProbeCaches,
  readCachedPeerHealth,
  readCachedUsb,
  readConnectedDisplays,
} from "../state-probe-cache";
import { annotateRelayDisplaySupport } from "../state-snapshot-service";
import { handleStateQuery } from "./telemetry-state";

async function handleUsbLearn(
  ctx: AppContext,
  body: { vidPid?: string; label?: string; clear?: boolean },
  set: { status?: number | string }
) {
  const { checkUsb, store, logger, emitEvent } = ctx;
  if (body.clear) {
    const next = store.update(() => ({ usbHubBinding: { vidPid: "" } }));
    invalidateStateProbeCaches(ctx.runtime);
    const usbHub = await checkUsb();
    emitEvent("state_changed", { reason: "usb_learn_cleared" });
    return { ok: true as const, usbHubBinding: next.usbHubBinding, usbHub, config: redactConfig(next) };
  }
  const cleanVidPid = sanitizeVidPid(body.vidPid);
  if (!cleanVidPid) {
    set.status = 400;
    return { ok: false, error: "invalid_vid_pid" };
  }
  const label =
    typeof body.label === "string" && body.label.trim() ? body.label.trim().slice(0, 64) : undefined;
  const next = store.update((cur) => ({
    usbHubBinding: {
      vidPid: cleanVidPid,
      ...(label ? { label } : cur.usbHubBinding.label ? { label: cur.usbHubBinding.label } : {}),
    },
  }));
  invalidateStateProbeCaches(ctx.runtime);
  const usbHub = await checkUsb();
  logger.info("usb", "usb.learn", `Bound monitor USB hub VID:PID ${cleanVidPid}`, {
    meta: { vidPid: cleanVidPid, label, attached: usbHub.hubAttachedToMac },
  });
  emitEvent("state_changed", { reason: "usb_learn", vidPid: cleanVidPid });
  return { ok: true as const, usbHubBinding: next.usbHubBinding, usbHub, config: redactConfig(next) };
}

async function handleAudioOutput(
  ctx: AppContext,
  body: { device: string; persist?: boolean },
  set: { status?: number | string }
) {
  const { audio, platform, store, logger, emitEvent } = ctx;
  const device = body.device.trim();
  if (!device) {
    set.status = 400;
    return { ok: false, error: "invalid_device_name" };
  }
  const res = await (audio.setNativeOutput
    ? audio.setNativeOutput(device)
    : platform.setDefaultAudioOutput(device));
  if (!res.ok) {
    set.status = 502;
    return res;
  }
  const selectedName = res.selected ?? device;
  if (body.persist) {
    store.update((cur) => ({ audio: { ...cur.audio, outputDevice: selectedName } }));
  }
  invalidateBridgeProbeCaches(ctx.runtime);
  logger.info("audio", "audio.output_switch", `Switched OS audio output to ${selectedName}`, {
    meta: { previous: res.previous, selected: selectedName, persisted: Boolean(body.persist) },
  });
  emitEvent("state_changed", { reason: "audio_output", device: selectedName });
  return { ...res, selected: selectedName };
}

async function handleDisplayMirror(ctx: AppContext, set: { status?: number | string }) {
  const { ddc, logger, emitEvent, invalidateDdcCache } = ctx;
  const startedAt = Date.now();
  invalidateDdcCache();
  const res = await ddc.run(["mirror"]);
  invalidateDdcCache();
  const durationMs = Date.now() - startedAt;
  logger.record({
    level: res.ok === false ? "error" : "info",
    category: "ddc",
    action: "display.mirror",
    ok: res.ok !== false,
    durationMs,
    message: res.ok === false ? "Display mirror repair failed" : "Display mirror repaired",
    meta: res,
  });
  if (res.ok === false) set.status = 502;
  else emitEvent("state_changed", { reason: "display_mirror" });
  return { ...res, ok: res.ok !== false, durationMs };
}

async function handleDisplayRetrain(ctx: AppContext, set: { status?: number | string }) {
  return withPhase1Lock(ctx.runtime, "svc:0", async () => {
    const {
      ddc,
      store,
      logger,
      emitEvent,
      invalidateDdcCache,
      armLocalDdcQuietWindow,
      clearLocalDdcQuietWindow,
      holdWake,
      checkDisplay,
      waitMs,
      isPeerRelayConfigured,
      writeBestVcp,
    } = ctx;
    const startedAt = Date.now();
    const config = store.read();
    armLocalDdcQuietWindow(6500);
    invalidateDdcCache();
    invalidateStateProbeCaches(ctx.runtime);

    const isHealthy = (d: Awaited<ReturnType<typeof checkDisplay>>) =>
      !d.asleep && d.physicalCount > 0 && !d.edidMissing;

    const retrainRes = await ddc.run(["retrain-display"]);
    const releaseWake = holdWake(12);
    let dpmsBounced = false;
    let displayAfter = await checkDisplay();
    try {
      for (let i = 0; i < 14 && !isHealthy(displayAfter); i++) {
        await waitMs(300);
        displayAfter = await checkDisplay();
      }

      // Secondary fallback: if Apple Silicon DCP still sees zero-EDID and peer relay can reach monitor DDC,
      // perform a soft DPMS cycle (0xD6=4 -> 0xD6=1) strictly via peer relay so local DP AUX stays 100% silent.
      if (!isHealthy(displayAfter) && isPeerRelayConfigured(config)) {
        armLocalDdcQuietWindow(7000);
        const off = await writeBestVcp(config, "0xD6", 4, { preferPeer: true, peerOnly: true });
        if (off.ok) {
          dpmsBounced = true;
          await waitMs(1800);
          await writeBestVcp(config, "0xD6", 1, { preferPeer: true, peerOnly: true });
          await waitMs(900);
          // Re-assert primary input so monitor Auto-Source Scan does not drift onto HDMI 1 after DPMS wake
          if (typeof config.modes.mac.inputVcp === "number") {
            await writeBestVcp(config, "0x60", config.modes.mac.inputVcp, { preferPeer: true, peerOnly: true });
          }
          await waitMs(700);
          await ddc.run(["wake"]);
          for (let i = 0; i < 12 && !isHealthy(displayAfter); i++) {
            await waitMs(350);
            displayAfter = await checkDisplay();
          }
        }
      }
    } finally {
      releaseWake();
    }

    const recovered = isHealthy(displayAfter);
    if (recovered) {
      await waitMs(400);
      clearLocalDdcQuietWindow();
    }
    invalidateDdcCache();
    invalidateStateProbeCaches(ctx.runtime);
    const durationMs = Date.now() - startedAt;
    const ok = retrainRes.ok !== false && recovered;
    logger.record({
      level: ok ? "info" : "warn",
      category: "ddc",
      action: "display.retrain",
      ok,
      durationMs,
      message: recovered
        ? `Display link re-trained (${displayAfter.resolution})`
        : `Display link re-train finished without valid EDID (${displayAfter.resolution})`,
      meta: { recovered, dpmsBounced, display: displayAfter, retrainRes },
    });
    if (retrainRes.ok === false && !recovered) set.status = 502;
    else emitEvent("state_changed", { reason: "display_retrain", recovered });
    return { ok, recovered, dpmsBounced, display: displayAfter, durationMs };
  });
}

async function handlePeersPair(
  ctx: AppContext,
  request: Request,
  server: Parameters<AppContext["resolvePeerIp"]>[1],
  body: { url: string; token?: string; enabled?: boolean },
  set: { status?: number | string }
) {
  const { auth, fetchImpl, store, emitEvent, resolvePeerIp, requireStepUp, invalidateDdcCache, markLocalDdcAlive } =
    ctx;
  const authCtx = auth.authenticateRequest(request, resolvePeerIp(request, server));
  const stepErr = requireStepUp(authCtx, set);
  if (stepErr) return stepErr;
  const safeUrl = normalizeAllowedPeerUrl(body.url);
  if (!safeUrl) {
    set.status = 400;
    return { ok: false, error: "invalid_peer_url" };
  }
  let peerHost = "";
  try {
    peerHost = new URL(safeUrl).hostname;
  } catch {
    peerHost = "";
  }
  const next = store.update((cur) => ({
    peerRelay: {
      enabled: body.enabled ?? true,
      windowsUrl: safeUrl,
      token:
        typeof body.token === "string" ? body.token.trim().slice(0, 128) : (cur.peerRelay.token ?? ""),
    },
    ...(peerHost && !cur.split.windowsHost.trim() ? { split: { ...cur.split, windowsHost: peerHost } } : {}),
    ...(peerHost && !cur.audio.windowsHost.trim() ? { audio: { ...cur.audio, windowsHost: peerHost } } : {}),
  }));
  markLocalDdcAlive();
  invalidateDdcCache();
  invalidateStateProbeCaches(ctx.runtime);
  const peerHealth = await checkPeerHealth(next.peerRelay, fetchImpl);
  emitEvent("state_changed", { reason: "peer_paired", url: safeUrl });
  return { ok: true as const, peerHealth, config: redactConfig(next) };
}

async function handleGetDisplays(ctx: AppContext) {
  const config = ctx.store.read();
  const cache = getProbeCache(ctx.runtime);
  const localQuiet = ctx.isLocalDdcQuiet();
  const localSilent = ctx.isLocalDdcSilentFast(config);
  const list = await readConnectedDisplays(ctx, {
    full: false,
    bypass: false,
    skipProbe: localSilent || localQuiet,
  });
  const cachedFast = ctx.runtime.cachedFastDdc;
  let relayStatus: { ok: boolean; via?: "local" | "windows-relay" } = { ok: false };
  if (cachedFast?.value?.ok && cachedFast.value.via === "windows-relay") {
    relayStatus = { ok: true, via: "windows-relay" };
  } else if (ctx.isPeerRelayConfigured(config) && list.some((d) => !d.builtin && !d.ddcSupported)) {
    const peerHealth = await readCachedPeerHealth(ctx, config, cache, false);
    if (peerHealth.reachable) relayStatus = { ok: true, via: "windows-relay" };
  }
  return {
    ok: true as const,
    displays: annotateRelayDisplaySupport(list, null, null, relayStatus),
  };
}

async function handleGetGamma(
  ctx: AppContext,
  query: Record<string, string | undefined>,
  set: { status?: number | string }
) {
  const startedAt = Date.now();
  const displayId =
    typeof query.display === "string" && query.display.trim() ? query.display.trim().slice(0, 64) : "";
  const args = displayId ? ["gamma-get", "--display", displayId] : ["gamma-get"];
  const res = await ctx.ddc.run(args);
  const durationMs = Date.now() - startedAt;
  if (res.ok === false) {
    set.status = 502;
    return { ...res, ok: false, durationMs };
  }
  return {
    ...res,
    ok: true as const,
    brightness: typeof res.brightness === "number" ? res.brightness : 100,
    transport: "software-gamma" as const,
    durationMs,
  };
}

async function handlePostGamma(
  ctx: AppContext,
  body: { brightness: number; displayId?: string },
  set: { status?: number | string }
) {
  const startedAt = Date.now();
  const brightness = Math.max(0, Math.min(100, Math.round(body.brightness)));
  const args = body.displayId
    ? ["gamma-set", String(brightness), "--display", body.displayId]
    : ["gamma-set", String(brightness)];
  const res = await ctx.ddc.run(args);
  const durationMs = Date.now() - startedAt;
  if (res.ok === false) {
    set.status = 502;
    return { ...res, durationMs };
  }
  ctx.emitEvent("vcp_confirmed", { code: "0x10", value: brightness, via: "software-gamma" });
  return { ...res, ok: true, brightness, durationMs };
}

async function handleGetPlatform(ctx: AppContext) {
  const config = ctx.store.read();
  const [remoteInfo, audioInv] = await Promise.all([
    ctx.platform.resolveRemotePlatform ? ctx.platform.resolveRemotePlatform().catch(() => null) : Promise.resolve(null),
    ctx.audio.listNativeOutputs?.() ?? ctx.platform.inspectAudioDevices(),
  ]);
  const platformName = remoteInfo?.platform ?? ctx.platform.platform;
  const displayName =
    remoteInfo?.platform === "macos"
      ? "macOS"
      : remoteInfo?.platform === "windows"
        ? "Windows"
        : remoteInfo?.platform === "linux"
          ? "Linux"
          : ctx.platform.displayName;
  return {
    ok: true as const,
    platform: platformName,
    displayName,
    modules: config.modules,
    usbHubBinding: config.usbHubBinding,
    kvmProviders: remoteInfo
      ? {
          deskflow: Boolean(remoteInfo.kvmBinaries.deskflow),
          inputLeap: Boolean(remoteInfo.kvmBinaries.inputLeap),
        }
      : {
          deskflow: Boolean(ctx.platform.detectKvmBinary("deskflow")),
          inputLeap: Boolean(ctx.platform.detectKvmBinary("input-leap")),
        },
    audio: audioInv ?? { defaultOutput: "", outputs: [], inputs: [] },
  };
}

export function createTelemetryRoutes(ctx: AppContext) {
  const { platform, ddc, audio, store, discoverPeers } = ctx;

  return new Elysia({ prefix: "/api" })
    .get("/state", ({ query }) => handleStateQuery(ctx, query))
    .get("/displays", () => handleGetDisplays(ctx))
    .get("/display/gamma", ({ query, set }) => handleGetGamma(ctx, query, set))
    .post("/display/gamma", ({ body, set }) => handlePostGamma(ctx, body, set), {
      body: t.Object({
        brightness: t.Number({ minimum: 0, maximum: 100 }),
        displayId: t.Optional(t.String({ maxLength: 64 })),
      }),
    })
    .get("/endpoints", async () => ddc.run(["list"]))
    .get("/usb-hub", async () => ({
      ok: true as const,
      usbHub: await readCachedUsb(ctx, store.read(), getProbeCache(ctx.runtime), false),
    }))
    .get("/platform", () => handleGetPlatform(ctx))
    .get("/usb/devices", async () => ({
      ok: true as const,
      devices: await platform.inspectUsbDevices(),
      binding: store.read().usbHubBinding,
    }))
    .post("/usb/learn", ({ body, set }) => handleUsbLearn(ctx, body, set), {
      body: t.Object({
        vidPid: t.Optional(t.String({ maxLength: 16 })),
        label: t.Optional(t.String({ maxLength: 64 })),
        clear: t.Optional(t.Boolean()),
      }),
    })
    .get("/audio/devices", async () => {
      const inv = await (audio.listNativeOutputs?.() ?? platform.inspectAudioDevices());
      return {
        ok: true as const,
        platform: platform.platform,
        defaultOutput: inv?.defaultOutput ?? "",
        outputs: inv?.outputs ?? [],
        inputs: inv?.inputs ?? [],
      };
    })
    .post("/audio/output", ({ body, set }) => handleAudioOutput(ctx, body, set), {
      body: t.Object({
        device: t.String({ minLength: 1, maxLength: 128 }),
        persist: t.Optional(t.Boolean()),
      }),
    })
    .post("/display/mirror", ({ set }) => handleDisplayMirror(ctx, set))
    .post("/display/retrain", ({ set }) => handleDisplayRetrain(ctx, set))
    .get("/peer/health", async () => ({
      ok: true as const,
      peerHealth: await readCachedPeerHealth(ctx, store.read(), getProbeCache(ctx.runtime), false),
    }))
    .get("/peers/discover", async ({ query }) => {
      const rawTimeout = typeof query.timeoutMs === "string" ? Number.parseInt(query.timeoutMs, 10) : NaN;
      const timeoutMs = Number.isFinite(rawTimeout) ? Math.max(200, Math.min(5_000, rawTimeout)) : 800;
      return { ok: true as const, peers: await discoverPeers(timeoutMs) };
    })
    .post(
      "/peers/pair",
      ({ request, body, set, server }) => handlePeersPair(ctx, request, server, body, set),
      {
        body: t.Object({
          url: t.String({ minLength: 1, maxLength: 128 }),
          token: t.Optional(t.String({ maxLength: 128 })),
          enabled: t.Optional(t.Boolean()),
        }),
      }
    );
}
