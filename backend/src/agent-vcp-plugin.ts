import { Elysia, t } from "elysia";
import { handleAgentDisplayInspect, handleAgentRetrainDisplay } from "./agent-power";
import { DANGEROUS_VCP_CODES, parseIntStrict, toHexByte } from "./config";
import { inspectConnectedDisplays, type DdcRunner } from "./ddc";

export interface AgentVcpDisplayPluginOpts {
  ddc: DdcRunner;
  isQuietNow: () => boolean;
  getQuietUntilMs: () => number;
  getQuietMeta: () => { quietWindow?: true; ddcQuietUntilMs?: number; ddcQuietRemainingMs?: number };
  armQuietWindow: (ms: number) => void;
  clearWakeHold: () => void;
  acquireWakeHold: (seconds: number) => void;
  invalidateStatusCache: () => void;
  getCachedStatus: (key: string) => Promise<Record<string, unknown>> | null;
  setCachedStatus: (key: string, promise: Promise<Record<string, unknown>>) => void;
}

export function buildDdcServiceArgs(base: string[], service?: string | number | null): string[] {
  const s = service !== undefined && service !== null ? String(service).trim() : "";
  if (s && /^\d+$/.test(s)) return [...base, "--service", s];
  return base;
}

function createVcpReadWritePlugin(opts: AgentVcpDisplayPluginOpts) {
  const { ddc, isQuietNow, getQuietMeta, invalidateStatusCache, getCachedStatus, setCachedStatus } = opts;
  return new Elysia()
    .get("/vcp", async ({ query, set }) => {
      if (isQuietNow()) return { ok: false as const, error: "local_ddc_quiet_window", ...getQuietMeta() };
      const code = parseIntStrict(query.code, 0, 255);
      if (code === null) {
        set.status = 400;
        return { ok: false as const, error: "invalid_vcp_code" };
      }
      return ddc.run(buildDdcServiceArgs(["get", toHexByte(code)], query.service));
    })
    .get("/vcp/batch", async ({ query, request }) => {
      if (isQuietNow()) return { ok: false as const, error: "local_ddc_quiet_window", values: {}, ...getQuietMeta() };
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
          return { ok: false as const, error: "local_ddc_quiet_window", ...getQuietMeta() };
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
        invalidateStatusCache();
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
      if (isQuietNow()) return { ok: false as const, responsive: false, error: "local_ddc_quiet_window", ...getQuietMeta() };
      const isFull = query.full === "1";
      const forceFresh = query.fresh === "1" || query.force === "1";
      const base = isFull ? ["status"] : ["status", "--fast"];
      const args = buildDdcServiceArgs(base, query.service);
      if (isFull || forceFresh) return ddc.run(args);
      const key = args.join(":");
      const hit = getCachedStatus(key);
      if (hit) return hit;
      const p = ddc.run(args).then((res) => {
        if (res.ok === false) invalidateStatusCache();
        return res;
      });
      setCachedStatus(key, p);
      return p;
    })
    .get("/safe-snapshot", ({ query }) => {
      if (isQuietNow()) return { ok: false as const, error: "local_ddc_quiet_window", ...getQuietMeta() };
      return ddc.run(buildDdcServiceArgs(["safe-snapshot"], query.service));
    })
    .get("/caps", ({ query }) => {
      if (isQuietNow()) return { ok: false as const, error: "local_ddc_quiet_window", ...getQuietMeta() };
      return ddc.run(buildDdcServiceArgs(["caps"], query.service));
    })
    .post("/scan", () => {
      if (isQuietNow()) return { ok: false as const, error: "local_ddc_quiet_window", ...getQuietMeta() };
      return ddc.run(["scan"]);
    });
}

function createDisplayPowerGammaPlugin(opts: AgentVcpDisplayPluginOpts) {
  const { ddc, isQuietNow, getQuietUntilMs, getQuietMeta, armQuietWindow, clearWakeHold, acquireWakeHold, invalidateStatusCache } = opts;
  return new Elysia()
    .get("/display", () => handleAgentDisplayInspect(ddc, armQuietWindow, getQuietUntilMs))
    .get("/displays", ({ query }) =>
      inspectConnectedDisplays(ddc, { skipDdcProbe: query.skipDdcProbe === "1" || isQuietNow() }).then((displays) => ({
        ok: true as const,
        displays,
        ...getQuietMeta(),
      }))
    )
    .post("/wake", () => {
      invalidateStatusCache();
      return ddc.run(["wake"]);
    })
    .post(
      "/hold-wake",
      ({ body }) => {
        const seconds = typeof body?.seconds === "number" ? body.seconds : 14;
        const quietMs = typeof body?.quietMs === "number" ? body.quietMs : 0;
        if (quietMs > 0) armQuietWindow(quietMs);
        acquireWakeHold(seconds);
        return {
          ok: true as const,
          seconds: Math.max(2, Math.min(30, Math.round(seconds))),
          quietMs,
          ...getQuietMeta(),
        };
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
    .post("/release-wake", () => {
      clearWakeHold();
      return { ok: true as const, released: true as const };
    })
    .post(
      "/retrain-display",
      ({ body }) => {
        invalidateStatusCache();
        return handleAgentRetrainDisplay({
          ddc,
          body: body ?? undefined,
          armQuietWindow,
          clearWakeHold,
          acquireWakeHold,
          getQuietUntilMs,
        });
      },
      {
        body: t.Optional(
          t.Object({
            sleepMs: t.Optional(t.Number({ minimum: 1000, maximum: 5000 })),
            quietMs: t.Optional(t.Number({ minimum: 0, maximum: 20_000 })),
          })
        ),
      }
    )
    .post("/mirror", () => ddc.run(["mirror"]));
}

function createGammaRoutesPlugin(ddc: DdcRunner) {
  return new Elysia()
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

/** Elysia plugin exposing agent VCP, fast-status, display discovery, wake, retrain, and software gamma routes. */
export function createVcpDisplayPlugin(opts: AgentVcpDisplayPluginOpts) {
  return new Elysia()
    .use(createVcpReadWritePlugin(opts))
    .use(createDisplayPowerGammaPlugin(opts))
    .use(createGammaRoutesPlugin(opts.ddc));
}
