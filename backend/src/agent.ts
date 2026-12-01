import { Elysia, t } from "elysia";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { hostname as osHostname } from "node:os";
import { join } from "node:path";
import { createAudioController, type AudioController } from "./audio";
import { atomicWriteText0600, isLoopbackIp, isPrivateLanIp, normalizeIp, safeStringEqual } from "./auth-net";
import {
  APP_VERSION,
  DANGEROUS_VCP_CODES,
  parseIntStrict,
  resolveUserConfigDir,
  toHexByte,
  type AudioShareConfig,
  type KvmProvider,
  type PeerRelayConfig,
  type SplitModeConfig,
} from "./config";
import {
  createNativeDdcRunner,
  inspectConnectedDisplays,
  inspectDisplaySummary,
  inspectUsbHub,
  type DdcRunner,
} from "./ddc";
import { createKvmController, type KvmController } from "./kvm";
import { createPlatformAdapter, type PlatformAdapter } from "./platform";

export interface HardwareAgentDeps {
  token?: string;
  tokenFilePath?: string;
  ddc?: DdcRunner;
  kvm?: KvmController;
  audio?: AudioController;
  platform?: PlatformAdapter;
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
  const explicit = opts?.token?.trim() || process.env.PANEDECK_AGENT_TOKEN?.trim() || process.env.PANEDECK_RELAY_TOKEN?.trim();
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

/**
 * Lightweight LAN-only Hardware Node Agent (`panedeck --agent --port 3850`).
 * Runs on Mac mini (or Linux/Windows workstations) while the Control Plane Hub runs 24/7 on `private`.
 */
export function createHardwareAgentApp(deps: HardwareAgentDeps = {}) {
  const { token } = loadOrInitAgentToken(deps);
  const ddc = deps.ddc ?? createNativeDdcRunner();
  const kvm = deps.kvm ?? createKvmController();
  const audio = deps.audio ?? createAudioController();
  const platform = deps.platform ?? createPlatformAdapter();

  const app = new Elysia()
    .onBeforeHandle(({ request, set, server }) => {
      const peerIp = resolveAgentPeerIp(request, server, deps.getPeerIp);
      if (!peerIp || (!isLoopbackIp(peerIp) && !isPrivateLanIp(peerIp))) {
        set.status = 403;
        return { ok: false as const, error: "forbidden_non_lan_ip" };
      }
      const pathname = new URL(request.url).pathname;
      if (request.method === "GET" && pathname === "/health") {
        return undefined;
      }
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
      capabilities: [
        "vcp",
        "vcp-batch",
        "status",
        "safe-snapshot",
        "caps",
        "display",
        "displays",
        "usb",
        "wake",
        "mirror",
        "gamma",
        "wol",
        "kvm",
        "audio",
      ],
    }))
    .get("/vcp", async ({ query, set }) => {
      const code = parseIntStrict(query.code, 0, 255);
      if (code === null) {
        set.status = 400;
        return { ok: false as const, error: "invalid_vcp_code" };
      }
      return ddc.run(buildDdcServiceArgs(["get", toHexByte(code)], query.service));
    })
    .get("/vcp/batch", async ({ query }) => {
      const rawCodes = (query.codes ?? "").split(",").map((s) => s.trim()).filter(Boolean).slice(0, 32);
      const values: Record<string, Record<string, unknown>> = {};
      for (const raw of rawCodes) {
        const code = parseIntStrict(raw, 0, 255);
        if (code === null) continue;
        const hex = toHexByte(code);
        const res = await ddc.run(buildDdcServiceArgs(["get", hex], query.service));
        if (res.ok !== false && typeof res.current === "number") {
          values[hex] = res;
        }
      }
      return { ok: true as const, values };
    })
    .post(
      "/vcp",
      async ({ body, set }) => {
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
          serviceIndex: t.Optional(t.Union([t.Integer({ minimum: 0, maximum: 7 }), t.Null()])),
        }),
      }
    )
    .get("/status", ({ query }) => {
      const base = query.full === "1" ? ["status"] : ["status", "--fast"];
      return ddc.run(buildDdcServiceArgs(base, query.service));
    })
    .get("/safe-snapshot", ({ query }) => ddc.run(buildDdcServiceArgs(["safe-snapshot"], query.service)))
    .get("/caps", ({ query }) => ddc.run(buildDdcServiceArgs(["caps"], query.service)))
    .post("/scan", () => ddc.run(["scan"]))
    .get("/display", () => inspectDisplaySummary(ddc))
    .get("/displays", ({ query }) =>
      inspectConnectedDisplays(ddc, { skipDdcProbe: query.skipDdcProbe === "1" }).then((displays) => ({
        ok: true as const,
        displays,
      }))
    )
    .post("/wake", () => ddc.run(["wake"]))
    .post("/mirror", () => ddc.run(["mirror"]))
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
    )
    .post(
      "/wol",
      ({ body, set }) => {
        const mac = body.mac.trim();
        if (!/^([0-9a-fA-F]{2}[:-]){5}[0-9a-fA-F]{2}$/.test(mac)) {
          set.status = 400;
          return { ok: false as const, error: "invalid_mac" };
        }
        return ddc.run(["wol", mac]);
      },
      { body: t.Object({ mac: t.String({ minLength: 17, maxLength: 17 }) }) }
    )
    .get("/usb", ({ query }) => inspectUsbHub(query.vidPid ? { vidPid: query.vidPid } : undefined))
    .get("/usb/devices", async () => ({ ok: true as const, devices: await platform.inspectUsbDevices() }))
    .post("/kvm/status", async ({ body }) => {
      const b = body as { split: SplitModeConfig; provider?: KvmProvider };
      return kvm.getStatus(b.split, b.provider);
    })
    .post("/kvm/write-configs", async ({ body }) => {
      const b = body as { split: SplitModeConfig; provider?: KvmProvider };
      return kvm.writeConfigs(b.split, b.provider);
    })
    .post("/kvm/start", async ({ body }) => {
      const b = body as {
        split: SplitModeConfig;
        opts?: { manual?: boolean; windowsSshAlias?: string; forceRestart?: boolean; peerRelay?: PeerRelayConfig; provider?: KvmProvider };
      };
      return kvm.start(b.split, b.opts);
    })
    .post("/kvm/stop", async ({ body }) => {
      const b = body as {
        split: SplitModeConfig;
        opts?: { manual?: boolean; windowsSshAlias?: string; peerRelay?: PeerRelayConfig; provider?: KvmProvider };
      };
      return kvm.stop(b.split, b.opts);
    })
    .post("/kvm/restart", async ({ body }) => {
      const b = body as {
        split: SplitModeConfig;
        opts?: { manual?: boolean; windowsSshAlias?: string; peerRelay?: PeerRelayConfig; provider?: KvmProvider };
      };
      return kvm.restart(b.split, b.opts);
    })
    .post("/audio/status", async ({ body }) => {
      const b = body as { cfg: AudioShareConfig };
      return audio.getStatus(b.cfg);
    })
    .get("/audio/devices", async () => ({
      ok: true as const,
      devices: (await audio.listNativeOutputs?.()) ?? null,
    }))
    .post(
      "/audio/output",
      async ({ body }) => (await audio.setNativeOutput?.(body.deviceName)) ?? { ok: false, error: "unsupported" },
      { body: t.Object({ deviceName: t.String({ minLength: 1, maxLength: 128 }) }) }
    )
    .post("/audio/ensure-output", async ({ body }) => {
      const b = body as { cfg: AudioShareConfig };
      return (await audio.ensureMacOutput?.(b.cfg)) ?? { ok: false, error: "unsupported" };
    })
    .post("/audio/start", async ({ body }) => {
      const b = body as {
        cfg: AudioShareConfig;
        opts?: { manual?: boolean; direction?: "win-to-mac" | "mac-to-win" | "auto"; peerRelay?: PeerRelayConfig };
      };
      return audio.start(b.cfg, b.opts);
    })
    .post("/audio/stop", async ({ body }) => {
      const b = body as {
        cfg: AudioShareConfig;
        opts?: { manual?: boolean; restoreMonitorAudio?: boolean; peerRelay?: PeerRelayConfig };
      };
      return audio.stop(b.cfg, b.opts);
    });

  return { app, token, close: () => ddc.close?.() };
}
