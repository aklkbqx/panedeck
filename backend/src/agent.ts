import { Elysia, t } from "elysia";
import { createAuthFailureLimiter, wrapCancelableCaptureStream } from "./agent-helpers";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { hostname as osHostname } from "node:os";
import { join } from "node:path";
import { createAgentInputStreamController, decodeAgentInputFrame } from "./agent-input";
import {
  handleAgentPeerRevive,
  handleAgentPower,
  handleAgentRemoteHealth,
  handleAgentWol,
  runDefaultPowerExec,
} from "./agent-power";
import { createVcpDisplayPlugin } from "./agent-vcp-plugin";
import { createAudioController, type AudioController } from "./audio";
import { atomicWriteText0600, isLoopbackIp, isPrivateLanIp, normalizeIp, safeStringEqual } from "./auth-net";
import {
  APP_VERSION,
  defaultAudioConfig,
  defaultSplitConfig,
  normalizeAllowedPeerUrl,
  resolveUserConfigDir,
  sanitizeAudio,
  sanitizeSplit,
  type AudioShareConfig,
  type HostPowerAction,
  type KvmProvider,
  type PeerRelayConfig,
  type SplitModeConfig,
} from "./config";
import {
  createNativeDdcRunner,
  inspectConnectedDisplays,
  type DdcRunner,
} from "./ddc";
import {
  normalizeCaptureOptions,
  resolveFfmpegBinary,
  spawnScreenCapture,
  type CaptureHandle,
  type CaptureOptions,
} from "./gateway/capture";
import {
  createKvmController,
  type CursorLockMode,
  type CursorTargetScreen,
  type KvmController,
  type PbpWatcherState,
} from "./kvm";
import { createPlatformAdapter, type PlatformAdapter } from "./platform";

export { decodeAgentInputFrame };

export interface HardwareAgentDeps {
  token?: string;
  tokenFilePath?: string;
  ddc?: DdcRunner;
  kvm?: KvmController;
  audio?: AudioController;
  platform?: PlatformAdapter;
  allowPower?: boolean;
  allowInput?: boolean;
  allowVideo?: boolean;
  videoCaptureFactory?: (opts: CaptureOptions) => CaptureHandle;
  osPlatform?: NodeJS.Platform;
  powerExec?: (cmd: string[]) => Promise<void> | void;
  getPeerIp?: (request: Request) => string | null;
}

export function loadOrInitAgentToken(opts?: { token?: string; tokenFilePath?: string }): {
  token: string;
  tokenFilePath: string;
} {
  const tokenFilePath =
    opts?.tokenFilePath?.trim() ||
    process.env.PANEDECK_AGENT_TOKEN_FILE?.trim() ||
    join(resolveUserConfigDir(), "node-relay.token");
  const explicit =
    opts?.token?.trim() ||
    process.env.PANEDECK_AGENT_TOKEN?.trim() ||
    process.env.PANEDECK_RELAY_TOKEN?.trim();
  if (explicit) return { token: explicit, tokenFilePath };
  if (existsSync(tokenFilePath)) {
    const existing = readFileSync(tokenFilePath, "utf8").trim();
    if (existing.length >= 24) return { token: existing, tokenFilePath };
  }
  const fresh = randomBytes(32).toString("hex");
  atomicWriteText0600(tokenFilePath, `${fresh}\n`);
  return { token: fresh, tokenFilePath };
}

function resolveAgentPeerIp(
  request: Request,
  server: { requestIP?: (req: Request) => { address?: string } | null } | null | undefined,
  custom?: (request: Request) => string | null
): string {
  if (custom) return normalizeIp(custom(request));
  return normalizeIp(server?.requestIP?.(request)?.address ?? "");
}

const MAX_AGENT_INPUT_PAYLOAD_BYTES = 65_536;
const MAX_AGENT_INPUT_FRAMES_PER_SEC = 300;
const SAFE_SSH_ALIAS_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/;

function sanitizeKvmProvider(raw: unknown): KvmProvider | undefined {
  return raw === "deskflow" || raw === "input-leap" || raw === "hardware-usb" || raw === "none"
    ? raw
    : undefined;
}

function sanitizeAgentPeerRelay(raw: unknown): PeerRelayConfig | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const safeUrl =
    typeof r.windowsUrl === "string" ? normalizeAllowedPeerUrl(r.windowsUrl.slice(0, 128)) : null;
  if (!safeUrl) return undefined;
  return {
    enabled: Boolean(r.enabled),
    windowsUrl: safeUrl,
    token: typeof r.token === "string" ? r.token.trim().slice(0, 128) : "",
  };
}

function sanitizeAgentSshAlias(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const t = raw.trim();
  return SAFE_SSH_ALIAS_RE.test(t) ? t : undefined;
}

function isInputReleaseOrReleaseAll(msg: unknown): boolean {
  if (msg instanceof Uint8Array || msg instanceof ArrayBuffer) {
    const bytes = msg instanceof Uint8Array ? msg : new Uint8Array(msg);
    const op = bytes[0];
    if (op === 0x14 && bytes.byteLength === 1) return true;
    if (op === 0x10 && bytes.byteLength === 5 && bytes[2] === 0) return true;
    if (op === 0x11 && bytes.byteLength === 7 && bytes[3] === 0) return true;
    return false;
  }
  if (msg && typeof msg === "object") {
    const m = msg as Record<string, unknown>;
    if (m.type === "release_all") return true;
    if ((m.type === "mouse_btn" || m.type === "key") && (m.down === 0 || m.down === false)) {
      return true;
    }
  }
  return false;
}

function exceedsInputPayloadBytes(msg: unknown): boolean {
  if (msg instanceof Uint8Array || msg instanceof ArrayBuffer) {
    return msg.byteLength > MAX_AGENT_INPUT_PAYLOAD_BYTES;
  }
  if (typeof msg === "string") {
    return Buffer.byteLength(msg, "utf8") > MAX_AGENT_INPUT_PAYLOAD_BYTES;
  }
  return false;
}

function createKvmRoutesPlugin(kvm: KvmController) {
  const splitBody = t.Object({
    split: t.Record(t.String(), t.Unknown()),
    provider: t.Optional(t.String()),
    peerRelay: t.Optional(t.Record(t.String(), t.Unknown())),
    opts: t.Optional(t.Record(t.String(), t.Unknown())),
  });
  type KvmBody = {
    split: unknown;
    provider?: unknown;
    peerRelay?: unknown;
    opts?: Record<string, unknown>;
  };
  const syncBody = t.Object({
    split: t.Record(t.String(), t.Unknown()),
    windowsSshAlias: t.Optional(t.String()),
    peerRelay: t.Optional(t.Record(t.String(), t.Unknown())),
  });
  const watcherBody = t.Object({
    state: t.Union([
      t.Literal("idle"),
      t.Literal("watching"),
      t.Literal("pbp-active"),
      t.Literal("fullscreen"),
      t.Literal("disabled"),
    ]),
    event: t.Optional(t.String({ maxLength: 256 })),
  });
  const cursorLockBody = t.Object({
    mode: t.Union([
      t.Literal("on"),
      t.Literal("off"),
      t.Literal("toggle"),
      t.Literal("auto"),
      t.Literal("keep"),
    ]),
    target: t.Optional(
      t.Union([t.Literal("current"), t.Literal("mac"), t.Literal("windows")])
    ),
    split: t.Optional(t.Record(t.String(), t.Unknown())),
    peerRelay: t.Optional(t.Record(t.String(), t.Unknown())),
  });
  const safeSplit = (raw: unknown) =>
    sanitizeSplit(raw as Partial<SplitModeConfig> | undefined, defaultSplitConfig());
  const safeOpts = (raw: Record<string, unknown> | undefined) => {
    if (!raw || typeof raw !== "object") return undefined;
    const peerRelay = sanitizeAgentPeerRelay(raw.peerRelay);
    const provider = sanitizeKvmProvider(raw.provider);
    const windowsSshAlias = sanitizeAgentSshAlias(raw.windowsSshAlias);
    return {
      ...(typeof raw.manual === "boolean" ? { manual: raw.manual } : {}),
      ...(typeof raw.forceRestart === "boolean" ? { forceRestart: raw.forceRestart } : {}),
      ...(windowsSshAlias ? { windowsSshAlias } : {}),
      ...(peerRelay ? { peerRelay } : {}),
      ...(provider ? { provider } : {}),
    };
  };
  return new Elysia()
    .post(
      "/kvm/status",
      ({ body }) => {
        const b = body as KvmBody;
        return kvm.getStatus(safeSplit(b.split), sanitizeKvmProvider(b.provider), sanitizeAgentPeerRelay(b.peerRelay));
      },
      { body: splitBody }
    )
    .post(
      "/kvm/write-configs",
      ({ body }) => {
        const b = body as KvmBody;
        return kvm.writeConfigs(safeSplit(b.split), sanitizeKvmProvider(b.provider));
      },
      { body: splitBody }
    )
    .post(
      "/kvm/start",
      ({ body }) => {
        const b = body as KvmBody;
        return kvm.start(safeSplit(b.split), safeOpts(b.opts));
      },
      { body: splitBody }
    )
    .post(
      "/kvm/stop",
      ({ body }) => {
        const b = body as KvmBody;
        return kvm.stop(safeSplit(b.split), safeOpts(b.opts));
      },
      { body: splitBody }
    )
    .post(
      "/kvm/restart",
      ({ body }) => {
        const b = body as KvmBody;
        return kvm.restart(safeSplit(b.split), safeOpts(b.opts));
      },
      { body: splitBody }
    )
    .post(
      "/kvm/sync-windows",
      ({ body }) => {
        const b = body as { split: unknown; windowsSshAlias?: unknown; peerRelay?: unknown };
        return kvm.syncWindowsOnly(
          safeSplit(b.split),
          sanitizeAgentSshAlias(b.windowsSshAlias),
          sanitizeAgentPeerRelay(b.peerRelay)
        );
      },
      { body: syncBody }
    )
    .post("/kvm/clear-override", () => { kvm.clearManualOverride(); return { ok: true as const }; })
    .post(
      "/kvm/watcher-state",
      ({ body }) => {
        kvm.noteWatcherState(body.state as PbpWatcherState, body.event);
        return { ok: true as const };
      },
      { body: watcherBody }
    )
    .post(
      "/kvm/cursor-lock",
      ({ body }) => {
        if (!kvm.setCursorLock) {
          return { ok: false as const, error: "cursor_lock_unsupported" };
        }
        return kvm.setCursorLock(
          body.mode as CursorLockMode,
          body.split ? safeSplit(body.split) : undefined,
          sanitizeAgentPeerRelay(body.peerRelay),
          (body.target as CursorTargetScreen | undefined) ?? "current"
        );
      },
      { body: cursorLockBody }
    );
}

function createAudioRoutesPlugin(audio: AudioController) {
  const audioBody = t.Object({
    cfg: t.Record(t.String(), t.Unknown()),
    peerRelay: t.Optional(t.Record(t.String(), t.Unknown())),
    opts: t.Optional(t.Record(t.String(), t.Unknown())),
  });
  type AudioReq = {
    cfg: unknown;
    peerRelay?: unknown;
    opts?: Record<string, unknown>;
  };
  const syncBody = t.Object({
    cfg: t.Record(t.String(), t.Unknown()),
    peerRelay: t.Optional(t.Record(t.String(), t.Unknown())),
  });
  const safeAudio = (raw: unknown) =>
    sanitizeAudio(raw as Partial<AudioShareConfig> | undefined, defaultAudioConfig());
  const safeAudioOpts = (raw: Record<string, unknown> | undefined) => {
    if (!raw || typeof raw !== "object") return undefined;
    const peerRelay = sanitizeAgentPeerRelay(raw.peerRelay);
    const direction: "win-to-mac" | "mac-to-win" | "auto" | undefined =
      raw.direction === "win-to-mac" || raw.direction === "mac-to-win" || raw.direction === "auto"
        ? raw.direction
        : undefined;
    return {
      ...(typeof raw.manual === "boolean" ? { manual: raw.manual } : {}),
      ...(direction ? { direction } : {}),
      ...(typeof raw.restoreMonitorAudio === "boolean"
        ? { restoreMonitorAudio: raw.restoreMonitorAudio }
        : {}),
      ...(peerRelay ? { peerRelay } : {}),
    };
  };
  return new Elysia()
    .post(
      "/audio/status",
      ({ body }) => {
        const b = body as AudioReq;
        return audio.getStatus(safeAudio(b.cfg), sanitizeAgentPeerRelay(b.peerRelay));
      },
      { body: audioBody }
    )
    .get("/audio/devices", async () => ({ ok: true as const, devices: (await audio.listNativeOutputs?.()) ?? null }))
    .post(
      "/audio/output",
      async ({ body }) => (await audio.setNativeOutput?.(body.deviceName)) ?? { ok: false, error: "unsupported" },
      { body: t.Object({ deviceName: t.String({ minLength: 1, maxLength: 128 }) }) }
    )
    .post(
      "/audio/ensure-output",
      async ({ body }) =>
        (await audio.ensureMacOutput?.(safeAudio((body as AudioReq).cfg))) ?? { ok: false, error: "unsupported" },
      { body: audioBody }
    )
    .post(
      "/audio/start",
      ({ body }) => {
        const b = body as AudioReq;
        return audio.start(safeAudio(b.cfg), safeAudioOpts(b.opts));
      },
      { body: audioBody }
    )
    .post(
      "/audio/stop",
      ({ body }) => {
        const b = body as AudioReq;
        return audio.stop(safeAudio(b.cfg), safeAudioOpts(b.opts));
      },
      { body: audioBody }
    )
    .post(
      "/audio/sync-windows",
      ({ body }) => {
        const b = body as { cfg: unknown; peerRelay?: unknown };
        return audio.syncWindowsOnly(safeAudio(b.cfg), sanitizeAgentPeerRelay(b.peerRelay));
      },
      { body: syncBody }
    )
    .post("/audio/clear-override", () => { audio.clearManualOverride(); return { ok: true as const }; });
}

function createBridgeRoutesPlugin(kvm: KvmController, audio: AudioController, platform: PlatformAdapter) {
  return new Elysia()
    .get("/usb", ({ query }) => platform.inspectUsbHub(query.vidPid ? { vidPid: query.vidPid } : undefined))
    .get("/usb/devices", async () => ({ ok: true as const, devices: await platform.inspectUsbDevices() }))
    .get("/platform", () => ({
      ok: true as const,
      platform: platform.platform,
      displayName: platform.displayName,
      kvmBinaries: {
        deskflow: Boolean(platform.detectKvmBinary("deskflow")),
        inputLeap: Boolean(platform.detectKvmBinary("input-leap")),
      },
    }))
    .use(createKvmRoutesPlugin(kvm))
    .use(createAudioRoutesPlugin(audio));
}

/**
 * Lightweight LAN-only Hardware Node Agent (`panedeck --agent --port 3850`).
 * Runs on Mac mini (or Linux/Windows workstations) while the Control Plane Hub runs 24/7 on a dedicated host.
 */
export function createHardwareAgentApp(deps: HardwareAgentDeps = {}) {
  const { token } = loadOrInitAgentToken(deps);
  const osPlatform = deps.osPlatform ?? process.platform;
  const ddc = deps.ddc ?? createNativeDdcRunner();
  const platform = deps.platform ?? createPlatformAdapter(osPlatform, { ddc });
  const kvm = deps.kvm ?? createKvmController({ ddc, platformAdapter: platform });
  const audio = deps.audio ?? createAudioController({ platformAdapter: platform });
  const allowPower =
    deps.allowPower ??
    (process.argv.includes("--allow-power") || process.env.PANEDECK_AGENT_ALLOW_POWER === "1");
  const allowInput =
    deps.allowInput ??
    (process.argv.includes("--allow-input") || process.env.PANEDECK_AGENT_ALLOW_INPUT === "1");
  const allowVideo =
    deps.allowVideo ??
    (process.argv.includes("--allow-video") || process.env.PANEDECK_AGENT_ALLOW_VIDEO === "1");
  const isVideoBackendAvailable = () => Boolean(deps.videoCaptureFactory || resolveFfmpegBinary());
  const inputSupported = allowInput && osPlatform !== "linux";
  const powerExec = deps.powerExec ?? runDefaultPowerExec;
  const hasCustomPowerExec = Boolean(deps.powerExec);
  const peerReviveCooldown = new Map<string, number>();
  const authRateLimiter = createAuthFailureLimiter();

  let ddcQuietUntil = 0;
  let releaseActiveWake: (() => void) | null = null;
  let activeVideoCapture: CaptureHandle | null = null;
  let activeVideoGen = 0;
  let agentClosed = false;
  let cachedStatusFast: { key: string; at: number; promise: Promise<Record<string, unknown>> } | null = null;
  const invalidateStatusCache = () => {
    cachedStatusFast = null;
  };
  const pendingPowerTimers = new Set<ReturnType<typeof setTimeout>>();
  const inputStream = createAgentInputStreamController(ddc);

  const getCapabilities = () => [
    "vcp", "vcp-batch", "status", "safe-snapshot", "caps", "display", "displays", "usb",
    "wake", "hold-wake", "release-wake", "retrain-display", "mirror", "gamma", "wol", "remote-health", "kvm", "audio", "peer-revive",
    ...(allowPower ? ["power"] : []),
    ...(inputSupported ? ["input"] : []),
    ...(allowVideo && isVideoBackendAvailable() ? ["video"] : []),
  ];

  const armQuietWindow = (ms: number) => {
    const clamped = Math.max(0, Math.min(20_000, Math.round(ms)));
    if (clamped > 0) {
      ddcQuietUntil = Math.max(ddcQuietUntil, Date.now() + clamped);
      invalidateStatusCache();
    }
  };
  const isQuietNow = () => Date.now() < ddcQuietUntil;
  const getQuietUntilMs = () => ddcQuietUntil;
  const getQuietMeta = (): {
    quietWindow?: true;
    ddcQuietUntilMs?: number;
    ddcQuietRemainingMs?: number;
  } => {
    const remaining = Math.max(0, ddcQuietUntil - Date.now());
    return remaining > 0
      ? { quietWindow: true as const, ddcQuietUntilMs: ddcQuietUntil, ddcQuietRemainingMs: remaining }
      : {};
  };
  const inputRateMap = new WeakMap<object, { windowStartMs: number; count: number }>();
  const allowInputFrame = (wsKey: object, msg: unknown): boolean => {
    if (exceedsInputPayloadBytes(msg)) return false;
    if (isInputReleaseOrReleaseAll(msg)) return true;
    const now = Date.now();
    let bucket = inputRateMap.get(wsKey);
    if (!bucket || now - bucket.windowStartMs >= 1_000) {
      bucket = { windowStartMs: now, count: 0 };
      inputRateMap.set(wsKey, bucket);
    }
    if (bucket.count >= MAX_AGENT_INPUT_FRAMES_PER_SEC) return false;
    bucket.count++;
    return true;
  };
  const clearWakeHold = () => {
    try {
      releaseActiveWake?.();
    } catch {
      // ignore
    }
    releaseActiveWake = null;
  };
  const acquireWakeHold = (seconds: number) => {
    clearWakeHold();
    releaseActiveWake = platform.holdDisplayWake(Math.max(2, Math.min(30, Math.round(seconds))));
  };

  const app = new Elysia()
    .onBeforeHandle({ as: "global" }, ({ request, set, server }) => {
      const peerIp = resolveAgentPeerIp(request, server, deps.getPeerIp);
      if (!peerIp || (!isLoopbackIp(peerIp) && !isPrivateLanIp(peerIp))) {
        set.status = 403;
        return { ok: false as const, error: "forbidden_non_lan_ip" };
      }
      if (request.method === "GET" && new URL(request.url).pathname === "/health") return undefined;
      if (authRateLimiter.isLimited(peerIp)) {
        set.status = 429;
        return { ok: false as const, error: "rate_limited" };
      }
      const provided = (request.headers.get("x-relay-token") ?? "").trim();
      if (!provided || !safeStringEqual(provided, token)) {
        const limited = authRateLimiter.recordFailure(peerIp);
        set.status = limited ? 429 : 401;
        return { ok: false as const, error: limited ? "rate_limited" : "unauthorized" };
      }
      authRateLimiter.clear(peerIp);
      return undefined;
    })
    .get("/health", () => ({
      ok: true as const,
      service: "panedeck-node-agent",
      version: APP_VERSION,
      os: osPlatform,
      host: osHostname().replace(/\.local$/i, ""),
      capabilities: getCapabilities(),
    }))
    .get("/remote/health", () =>
      handleAgentRemoteHealth({
        ddc,
        baseCapabilities: getCapabilities(),
        allowPower,
        allowInput,
        allowVideo,
        videoAvailable: isVideoBackendAvailable(),
        platform: osPlatform,
        getQuietUntilMs,
      })
    )
    .get("/video/stream", async ({ query, request, set }) => {
      if (!allowVideo) {
        set.status = 403;
        return { ok: false as const, error: "video_disabled" };
      }
      if (!isVideoBackendAvailable()) {
        set.status = 503;
        return { ok: false as const, error: "ffmpeg_unavailable" };
      }
      if (request.signal?.aborted || agentClosed) {
        return new Response(null, { status: 499 });
      }
      const captureOpts = normalizeCaptureOptions({
        fps: query.fps !== undefined ? Number(query.fps) : undefined,
        bitrateKbps: query.bitrateKbps !== undefined ? Number(query.bitrateKbps) : undefined,
        maxWidth: query.maxWidth !== undefined ? Number(query.maxWidth) : undefined,
        displayIndex: query.display !== undefined ? Number(query.display) : undefined,
        platform: osPlatform,
      });

      const myVideoGen = ++activeVideoGen;
      const displays = await Promise.race([
        inspectConnectedDisplays(ddc, { skipDdcProbe: true }).catch(() => []),
        Bun.sleep(250).then(() => []),
      ]);
      if (request.signal?.aborted || agentClosed || myVideoGen !== activeVideoGen) {
        return new Response(null, { status: 499 });
      }
      const targetDisp =
        displays[captureOpts.displayIndex] ??
        displays.find((d) => d.isMain) ??
        displays[0];
      const dispW = targetDisp?.pixelWidth;
      const dispH = targetDisp?.pixelHeight;

      activeVideoCapture?.stop();
      activeVideoCapture = null;

      const factory = deps.videoCaptureFactory ?? spawnScreenCapture;
      const capture = factory(captureOpts);
      activeVideoCapture = capture;

      const stopThisCapture = () => {
        capture.stop();
        if (activeVideoCapture === capture) {
          activeVideoCapture = null;
        }
      };
      if (request.signal?.aborted) {
        stopThisCapture();
        return new Response(null, { status: 499 });
      }
      request.signal?.addEventListener("abort", stopThisCapture, { once: true });

      const headers: Record<string, string> = {
        "Content-Type": "video/h264",
        "Cache-Control": "no-store",
        "X-PaneDeck-Video-Fps": String(captureOpts.fps),
      };
      if (dispW && dispH) {
        const scaledW = Math.min(dispW, captureOpts.maxWidth) & ~1;
        const scaledH = Math.max(2, Math.round((dispH * scaledW) / dispW) & ~1);
        headers["X-PaneDeck-Video-Width"] = String(scaledW || dispW);
        headers["X-PaneDeck-Video-Height"] = String(scaledH || dispH);
      }

      return new Response(wrapCancelableCaptureStream(capture, stopThisCapture), { status: 200, headers });
    })
    .use(
      createVcpDisplayPlugin({
        ddc,
        isQuietNow,
        getQuietUntilMs,
        getQuietMeta,
        armQuietWindow,
        clearWakeHold,
        acquireWakeHold,
        invalidateStatusCache,
        getCachedStatus: (key) =>
          cachedStatusFast && cachedStatusFast.key === key && Date.now() - cachedStatusFast.at < 2_000
            ? cachedStatusFast.promise
            : null,
        setCachedStatus: (key, promise) => {
          cachedStatusFast = { key, at: Date.now(), promise };
        },
      })
    )
    .post("/wol", ({ body, set }) => handleAgentWol({ ddc, body, set }), {
      body: t.Object({
        mac: t.String({ minLength: 12, maxLength: 32 }),
        broadcast: t.Optional(t.String({ maxLength: 32 })),
        port: t.Optional(t.Number({ minimum: 7, maximum: 9 })),
        burst: t.Optional(t.Number({ minimum: 1, maximum: 5 })),
      }),
    })
    .post(
      "/peer/revive",
      ({ body, set }) =>
        handleAgentPeerRevive({
          body: body ?? undefined,
          set,
          cooldowns: peerReviveCooldown,
          powerExec,
          hasCustomPowerExec,
        }),
      {
        body: t.Optional(
          t.Object({
            windowsSshAlias: t.Optional(t.String({ maxLength: 64 })),
          })
        ),
      }
    )
    .post(
      "/power",
      ({ body, set }) =>
        handleAgentPower({
          allowPower,
          body: { action: body.action as HostPowerAction, delaySec: body.delaySec },
          set,
          pendingPowerTimers,
          powerExec,
          ddc,
          platform: osPlatform,
        }),
      {
        body: t.Object({
          action: t.Union([t.Literal("lock"), t.Literal("sleep"), t.Literal("reboot"), t.Literal("shutdown")]),
          delaySec: t.Optional(t.Number({ minimum: 0, maximum: 30 })),
        }),
      }
    )
    .ws("/input/stream", {
      maxPayloadLength: MAX_AGENT_INPUT_PAYLOAD_BYTES,
      beforeHandle({ set }) {
        if (!allowInput) {
          set.status = 403;
          return { ok: false as const, error: "input_disabled" };
        }
        if (!inputSupported) {
          set.status = 501;
          return { ok: false as const, error: "linux_uinput_not_implemented" };
        }
        return undefined;
      },
      open(ws) {
        const wsKey = ws.raw as unknown as object;
        inputRateMap.set(wsKey, { windowStartMs: Date.now(), count: 0 });
        inputStream.open(wsKey, () => {
          try {
            ws.close();
          } catch {
            // ignore
          }
        });
      },
      async message(ws, msg) {
        const wsKey = ws.raw as unknown as object;
        if (!allowInputFrame(wsKey, msg)) return;
        await inputStream.message(wsKey, msg);
      },
      close(ws) {
        const wsKey = ws.raw as unknown as object;
        inputRateMap.delete(wsKey);
        inputStream.closeSocket(wsKey);
      },
    })
    .use(createBridgeRoutesPlugin(kvm, audio, platform));

  return {
    app,
    token,
    close: () => {
      agentClosed = true;
      activeVideoGen++;
      for (const tmr of pendingPowerTimers) clearTimeout(tmr);
      pendingPowerTimers.clear();
      activeVideoCapture?.stop();
      activeVideoCapture = null;
      inputStream.shutdown();
      kvm.stopGameLock?.();
      clearWakeHold();
      ddc.close?.();
      platform.close?.();
    },
  };
}
