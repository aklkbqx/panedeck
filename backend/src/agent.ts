import { Elysia, t } from "elysia";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { hostname as osHostname } from "node:os";
import { join } from "node:path";
import { createAgentInputStreamController, decodeAgentInputFrame } from "./agent-input";
import {
  handleAgentDisplayInspect,
  handleAgentPower,
  handleAgentRemoteHealth,
  handleAgentRetrainDisplay,
  handleAgentWol,
} from "./agent-power";
import { createAudioController, type AudioController } from "./audio";
import { atomicWriteText0600, isLoopbackIp, isPrivateLanIp, normalizeIp, safeStringEqual } from "./auth-net";
import {
  APP_VERSION,
  DANGEROUS_VCP_CODES,
  parseIntStrict,
  resolveUserConfigDir,
  toHexByte,
  type AudioShareConfig,
  type HostPowerAction,
  type KvmProvider,
  type PeerRelayConfig,
  type SplitModeConfig,
} from "./config";
import {
  createNativeDdcRunner,
  inspectConnectedDisplays,
  inspectUsbHub,
  type DdcRunner,
} from "./ddc";
import { createKvmController, type KvmController } from "./kvm";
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

function buildDdcServiceArgs(base: string[], service?: string | number | null): string[] {
  const s = service !== undefined && service !== null ? String(service).trim() : "";
  if (s && /^\d+$/.test(s)) return [...base, "--service", s];
  return base;
}

function createKvmRoutesPlugin(kvm: KvmController) {
  const splitBody = t.Object({
    split: t.Record(t.String(), t.Unknown()),
    provider: t.Optional(t.String()),
    opts: t.Optional(t.Record(t.String(), t.Unknown())),
  });
  return new Elysia()
    .post(
      "/kvm/status",
      async ({ body }) => {
        const b = body as unknown as { split: SplitModeConfig; provider?: KvmProvider };
        return kvm.getStatus(b.split, b.provider);
      },
      { body: splitBody }
    )
    .post(
      "/kvm/write-configs",
      async ({ body }) => {
        const b = body as unknown as { split: SplitModeConfig; provider?: KvmProvider };
        return kvm.writeConfigs(b.split, b.provider);
      },
      { body: splitBody }
    )
    .post(
      "/kvm/start",
      async ({ body }) => {
        const b = body as unknown as {
          split: SplitModeConfig;
          opts?: { manual?: boolean; windowsSshAlias?: string; forceRestart?: boolean; peerRelay?: PeerRelayConfig; provider?: KvmProvider };
        };
        return kvm.start(b.split, b.opts);
      },
      { body: splitBody }
    )
    .post(
      "/kvm/stop",
      async ({ body }) => {
        const b = body as unknown as {
          split: SplitModeConfig;
          opts?: { manual?: boolean; windowsSshAlias?: string; peerRelay?: PeerRelayConfig; provider?: KvmProvider };
        };
        return kvm.stop(b.split, b.opts);
      },
      { body: splitBody }
    )
    .post(
      "/kvm/restart",
      async ({ body }) => {
        const b = body as unknown as {
          split: SplitModeConfig;
          opts?: { manual?: boolean; windowsSshAlias?: string; peerRelay?: PeerRelayConfig; provider?: KvmProvider };
        };
        return kvm.restart(b.split, b.opts);
      },
      { body: splitBody }
    );
}

function createAudioRoutesPlugin(audio: AudioController) {
  const audioBody = t.Object({
    cfg: t.Record(t.String(), t.Unknown()),
    opts: t.Optional(t.Record(t.String(), t.Unknown())),
  });
  return new Elysia()
    .post(
      "/audio/status",
      async ({ body }) => {
        const b = body as unknown as { cfg: AudioShareConfig };
        return audio.getStatus(b.cfg);
      },
      { body: audioBody }
    )
    .get("/audio/devices", async () => ({
      ok: true as const,
      devices: (await audio.listNativeOutputs?.()) ?? null,
    }))
    .post(
      "/audio/output",
      async ({ body }) => (await audio.setNativeOutput?.(body.deviceName)) ?? { ok: false, error: "unsupported" },
      { body: t.Object({ deviceName: t.String({ minLength: 1, maxLength: 128 }) }) }
    )
    .post(
      "/audio/ensure-output",
      async ({ body }) => {
        const b = body as unknown as { cfg: AudioShareConfig };
        return (await audio.ensureMacOutput?.(b.cfg)) ?? { ok: false, error: "unsupported" };
      },
      { body: audioBody }
    )
    .post(
      "/audio/start",
      async ({ body }) => {
        const b = body as unknown as {
          cfg: AudioShareConfig;
          opts?: { manual?: boolean; direction?: "win-to-mac" | "mac-to-win" | "auto"; peerRelay?: PeerRelayConfig };
        };
        return audio.start(b.cfg, b.opts);
      },
      { body: audioBody }
    )
    .post(
      "/audio/stop",
      async ({ body }) => {
        const b = body as unknown as {
          cfg: AudioShareConfig;
          opts?: { manual?: boolean; restoreMonitorAudio?: boolean; peerRelay?: PeerRelayConfig };
        };
        return audio.stop(b.cfg, b.opts);
      },
      { body: audioBody }
    );
}

function createBridgeRoutesPlugin(kvm: KvmController, audio: AudioController, platform: PlatformAdapter) {
  return new Elysia()
    .get("/usb", ({ query }) => inspectUsbHub(query.vidPid ? { vidPid: query.vidPid } : undefined))
    .get("/usb/devices", async () => ({ ok: true as const, devices: await platform.inspectUsbDevices() }))
    .use(createKvmRoutesPlugin(kvm))
    .use(createAudioRoutesPlugin(audio));
}

function createVcpDisplayPlugin(opts: {
  ddc: DdcRunner;
  isQuietNow: () => boolean;
  armQuietWindow: (ms: number) => void;
  clearWakeHold: () => void;
  acquireWakeHold: (seconds: number) => void;
}) {
  const { ddc, isQuietNow, armQuietWindow, clearWakeHold, acquireWakeHold } = opts;
  return new Elysia()
    .get("/vcp", async ({ query, set }) => {
      if (isQuietNow()) return { ok: false as const, error: "local_ddc_quiet_window", quietWindow: true };
      const code = parseIntStrict(query.code, 0, 255);
      if (code === null) {
        set.status = 400;
        return { ok: false as const, error: "invalid_vcp_code" };
      }
      return ddc.run(buildDdcServiceArgs(["get", toHexByte(code)], query.service));
    })
    .get("/vcp/batch", async ({ query, request }) => {
      if (isQuietNow()) return { ok: false as const, error: "local_ddc_quiet_window", quietWindow: true, values: {} };
      const rawCodes = (query.codes ?? "").split(",").map((s) => s.trim()).filter(Boolean).slice(0, 32);
      const values: Record<string, Record<string, unknown>> = {};
      for (const raw of rawCodes) {
        if (request.signal?.aborted) break;
        const code = parseIntStrict(raw, 0, 255);
        if (code === null) continue;
        const hex = toHexByte(code);
        const res = await ddc.run(buildDdcServiceArgs(["get", hex], query.service));
        if (res.ok !== false && typeof res.current === "number") values[hex] = res;
      }
      return { ok: true as const, values };
    })
    .post(
      "/vcp",
      async ({ body, set }) => {
        if (isQuietNow() && body.bypassQuiet !== true) {
          return { ok: false as const, error: "local_ddc_quiet_window", quietWindow: true };
        }
        const code = parseIntStrict(body.code, 0, 255);
        const value = parseIntStrict(body.value, 0, 65535);
        if (code === null || value === null) {
          set.status = 400;
          return { ok: false as const, error: "invalid_vcp_or_value" };
        }
        if (DANGEROUS_VCP_CODES.has(code)) {
          set.status = 403;
          return { ok: false as const, error: "blocked_factory_reset_vcp" };
        }
        return ddc.run(buildDdcServiceArgs(["set", toHexByte(code), String(value)], body.serviceIndex));
      },
      {
        body: t.Object({
          code: t.Union([t.String(), t.Number()]),
          value: t.Union([t.String(), t.Number()]),
          serviceIndex: t.Optional(t.Union([t.Integer({ minimum: 0, maximum: 11 }), t.Null()])),
          bypassQuiet: t.Optional(t.Boolean()),
        }),
      }
    )
    .get("/status", ({ query }) => {
      if (isQuietNow()) return { ok: false as const, responsive: false, error: "local_ddc_quiet_window", quietWindow: true };
      const base = query.full === "1" ? ["status"] : ["status", "--fast"];
      return ddc.run(buildDdcServiceArgs(base, query.service));
    })
    .get("/safe-snapshot", ({ query }) => {
      if (isQuietNow()) return { ok: false as const, error: "local_ddc_quiet_window", quietWindow: true };
      return ddc.run(buildDdcServiceArgs(["safe-snapshot"], query.service));
    })
    .get("/caps", ({ query }) => {
      if (isQuietNow()) return { ok: false as const, error: "local_ddc_quiet_window", quietWindow: true };
      return ddc.run(buildDdcServiceArgs(["caps"], query.service));
    })
    .post("/scan", () => {
      if (isQuietNow()) return { ok: false as const, error: "local_ddc_quiet_window", quietWindow: true };
      return ddc.run(["scan"]);
    })
    .get("/display", () => handleAgentDisplayInspect(ddc, armQuietWindow))
    .get("/displays", ({ query }) =>
      inspectConnectedDisplays(ddc, { skipDdcProbe: query.skipDdcProbe === "1" || isQuietNow() }).then((displays) => ({
        ok: true as const,
        displays,
      }))
    )
    .post("/wake", () => ddc.run(["wake"]))
    .post(
      "/hold-wake",
      ({ body }) => {
        const seconds = typeof body?.seconds === "number" ? body.seconds : 14;
        const quietMs = typeof body?.quietMs === "number" ? body.quietMs : 0;
        if (quietMs > 0) armQuietWindow(quietMs);
        acquireWakeHold(seconds);
        return { ok: true as const, seconds: Math.max(2, Math.min(30, Math.round(seconds))), quietMs };
      },
      {
        body: t.Optional(
          t.Object({
            seconds: t.Optional(t.Number({ minimum: 2, maximum: 30 })),
            quietMs: t.Optional(t.Number({ minimum: 0, maximum: 20_000 })),
          })
        ),
      }
    )
    .post(
      "/retrain-display",
      ({ body }) =>
        handleAgentRetrainDisplay({ ddc, body: body ?? undefined, armQuietWindow, clearWakeHold, acquireWakeHold }),
      {
        body: t.Optional(
          t.Object({
            sleepMs: t.Optional(t.Number({ minimum: 1000, maximum: 5000 })),
            quietMs: t.Optional(t.Number({ minimum: 0, maximum: 20_000 })),
          })
        ),
      }
    )
    .post("/mirror", () => ddc.run(["mirror"]))
    .get("/gamma", ({ query }) => {
      const displayId =
        typeof query.display === "string" && query.display.trim()
          ? query.display.trim().slice(0, 64)
          : "";
      return ddc.run(displayId ? ["gamma-get", "--display", displayId] : ["gamma-get"]);
    })
    .post(
      "/gamma",
      ({ body }) => {
        const args = ["gamma-set", String(Math.round(body.brightness))];
        if (body.displayId) args.push("--display", body.displayId);
        return ddc.run(args);
      },
      {
        body: t.Object({
          brightness: t.Number({ minimum: 0, maximum: 100 }),
          displayId: t.Optional(t.String({ maxLength: 64 })),
        }),
      }
    );
}

/**
 * Lightweight LAN-only Hardware Node Agent (`panedeck --agent --port 3850`).
 * Runs on Mac mini (or Linux/Windows workstations) while the Control Plane Hub runs 24/7 on a dedicated host.
 */
export function createHardwareAgentApp(deps: HardwareAgentDeps = {}) {
  const { token } = loadOrInitAgentToken(deps);
  const ddc = deps.ddc ?? createNativeDdcRunner();
  const kvm = deps.kvm ?? createKvmController();
  const audio = deps.audio ?? createAudioController();
  const platform = deps.platform ?? createPlatformAdapter();
  const allowPower =
    deps.allowPower ??
    (process.argv.includes("--allow-power") || process.env.PANEDECK_AGENT_ALLOW_POWER === "1");
  const allowInput =
    deps.allowInput ??
    (process.argv.includes("--allow-input") || process.env.PANEDECK_AGENT_ALLOW_INPUT === "1");
  const powerExec =
    deps.powerExec ??
    ((cmd: string[]) => {
      try {
        Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" });
      } catch {
        // ignore spawn failure on unsupported OS
      }
    });

  let ddcQuietUntil = 0;
  let releaseActiveWake: (() => void) | null = null;
  const pendingPowerTimers = new Set<ReturnType<typeof setTimeout>>();
  const inputStream = createAgentInputStreamController(ddc);

  const baseCapabilities = [
    "vcp", "vcp-batch", "status", "safe-snapshot", "caps", "display", "displays", "usb",
    "wake", "hold-wake", "retrain-display", "mirror", "gamma", "wol", "remote-health", "kvm", "audio",
    ...(allowPower ? ["power"] : []),
    ...(allowInput ? ["input"] : []),
  ];

  const armQuietWindow = (ms: number) => {
    const clamped = Math.max(0, Math.min(20_000, Math.round(ms)));
    if (clamped > 0) ddcQuietUntil = Math.max(ddcQuietUntil, Date.now() + clamped);
  };
  const isQuietNow = () => Date.now() < ddcQuietUntil;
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
      const provided = (request.headers.get("x-relay-token") ?? "").trim();
      if (!provided || !safeStringEqual(provided, token)) {
        set.status = 401;
        return { ok: false as const, error: "unauthorized" };
      }
      return undefined;
    })
    .get("/health", () => ({
      ok: true as const,
      service: "panedeck-node-agent",
      version: APP_VERSION,
      os: process.platform,
      host: osHostname().replace(/\.local$/i, ""),
      capabilities: baseCapabilities,
    }))
    .get("/remote/health", () => handleAgentRemoteHealth({ ddc, baseCapabilities, allowPower, allowInput }))
    .use(createVcpDisplayPlugin({ ddc, isQuietNow, armQuietWindow, clearWakeHold, acquireWakeHold }))
    .post("/wol", ({ body, set }) => handleAgentWol({ ddc, body, set }), {
      body: t.Object({
        mac: t.String({ minLength: 17, maxLength: 17 }),
        broadcast: t.Optional(t.String({ maxLength: 32 })),
        port: t.Optional(t.Number({ minimum: 7, maximum: 9 })),
        burst: t.Optional(t.Number({ minimum: 1, maximum: 5 })),
      }),
    })
    .post(
      "/power",
      ({ body, set }) =>
        handleAgentPower({
          allowPower,
          body: { action: body.action as HostPowerAction, delaySec: body.delaySec },
          set,
          pendingPowerTimers,
          powerExec,
        }),
      {
        body: t.Object({
          action: t.Union([t.Literal("lock"), t.Literal("sleep"), t.Literal("reboot"), t.Literal("shutdown")]),
          delaySec: t.Optional(t.Number({ minimum: 0, maximum: 30 })),
        }),
      }
    )
    .ws("/input/stream", {
      beforeHandle({ set }) {
        if (!allowInput) {
          set.status = 403;
          return { ok: false as const, error: "input_disabled" };
        }
        return undefined;
      },
      open(ws) {
        inputStream.open(ws.raw as unknown as object, () => {
          try {
            ws.close();
          } catch {
            // ignore
          }
        });
      },
      async message(ws, msg) {
        await inputStream.message(ws.raw as unknown as object, msg);
      },
      close(ws) {
        inputStream.closeSocket(ws.raw as unknown as object);
      },
    })
    .use(createBridgeRoutesPlugin(kvm, audio, platform));

  return {
    app,
    token,
    close: () => {
      for (const tmr of pendingPowerTimers) clearTimeout(tmr);
      pendingPowerTimers.clear();
      inputStream.shutdown();
      clearWakeHold();
      ddc.close?.();
    },
  };
}
