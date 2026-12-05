import { Elysia, t } from "elysia";
import { redactConfig } from "../../config";
import { buildDisplayConfigResetPatch, buildSafePictureResetSteps, SAFE_PICTURE_DEFAULTS } from "../../config-reset";
import { loadCommunityProfiles, matchMonitorProfile, resolveEffectiveDisplayName } from "../../profiles";
import type { AppContext } from "../context";
import { monitorKeyFor, withPhase1Lock } from "../mode/concurrency";
import { invalidateStateProbeCaches, readConnectedDisplays } from "../state-probe-cache";

async function executePictureReset(
  ctx: AppContext,
  body: { serviceIndex?: number; displayId?: string; syncAllDisplays?: boolean } | undefined,
  set: { status?: number | string }
) {
  return withPhase1Lock(ctx.runtime, monitorKeyFor(body?.serviceIndex), async () => {
    const { ddc, store, logger, emitEvent, invalidateDdcCache, writeBestVcp } = ctx;
    const startedAt = Date.now();
    invalidateDdcCache();
    invalidateStateProbeCaches(ctx.runtime);
    const cfg = store.read();
    const steps = buildSafePictureResetSteps();
    const requiredSteps = steps.filter((s) => s.required);
    const optionalSteps = steps.filter((s) => !s.required);
    const results: Array<{ code: string; value: number; ok: boolean; via?: string; error?: string }> = [];

    for (const step of requiredSteps) {
      const wr = await writeBestVcp(cfg, step.code, step.value, { serviceIndex: body?.serviceIndex });
      results.push({
        code: step.code,
        value: step.value,
        ok: wr.ok,
        via: wr.via,
        ...(wr.error ? { error: wr.error } : {}),
      });
    }

    const primaryOk = results.some((r) => r.ok);
    let transport: "ddc" | "software-gamma" = "ddc";

    if (primaryOk) {
      for (const step of optionalSteps) {
        const wr = await writeBestVcp(cfg, step.code, step.value, { serviceIndex: body?.serviceIndex });
        results.push({
          code: step.code,
          value: step.value,
          ok: wr.ok,
          via: wr.via,
          ...(wr.error ? { error: wr.error } : {}),
        });
      }
    } else {
      const gammaArgs = body?.displayId
        ? ["gamma-set", String(SAFE_PICTURE_DEFAULTS.brightness), "--display", body.displayId]
        : ["gamma-set", String(SAFE_PICTURE_DEFAULTS.brightness)];
      const gRes = await ddc.run(gammaArgs);
      if (gRes.ok !== false) {
        transport = "software-gamma";
      } else {
        const durationMs = Date.now() - startedAt;
        logger.error("ddc", "picture.reset", "Picture reset failed on DDC and software gamma", { durationMs });
        set.status = 502;
        return { ok: false as const, error: "picture_reset_failed", results, durationMs };
      }
    }

    if (body?.syncAllDisplays === true) {
      const allDisplays = await readConnectedDisplays(ctx, { full: false, bypass: false, skipProbe: true });
      const targetSvcIdx = typeof body.serviceIndex === "number" ? body.serviceIndex : 0;
      const primaryExternalId =
        body.serviceIndex === undefined && !body.displayId
          ? (allDisplays.find((d) => !d.builtin && d.serviceIndex === targetSvcIdx)?.id ??
            allDisplays.find((d) => !d.builtin && d.isMain)?.id ??
            allDisplays.find((d) => !d.builtin)?.id ??
            null)
          : null;
      for (const disp of allDisplays) {
        if (disp.asleep || disp.mirrored) continue;
        if (disp.serviceIndex === targetSvcIdx && (typeof body.serviceIndex === "number" || !body.displayId)) continue;
        if (primaryExternalId && disp.id === primaryExternalId) continue;
        if (body.displayId && disp.id === body.displayId) continue;
        if (disp.serviceIndex !== null && disp.ddcSupported !== false) {
          const r = await ddc.run(["set", "0x10", String(SAFE_PICTURE_DEFAULTS.brightness), "--service", String(disp.serviceIndex)]);
          if (r.ok === false && disp.ddcSupported === null) {
            await ddc.run(["gamma-set", String(SAFE_PICTURE_DEFAULTS.brightness), "--display", disp.id]);
          }
        } else {
          await ddc.run(["gamma-set", String(SAFE_PICTURE_DEFAULTS.brightness), "--display", disp.id]);
        }
      }
    }

    const appliedValues: Partial<typeof SAFE_PICTURE_DEFAULTS> =
      transport === "software-gamma"
        ? { brightness: SAFE_PICTURE_DEFAULTS.brightness }
        : {
            ...(results.some((r) => r.code.toUpperCase() === "0X10" && r.ok)
              ? { brightness: SAFE_PICTURE_DEFAULTS.brightness }
              : {}),
            ...(results.some((r) => r.code.toUpperCase() === "0X12" && r.ok)
              ? { contrast: SAFE_PICTURE_DEFAULTS.contrast }
              : {}),
            ...(results.some((r) => r.code.toUpperCase() === "0X62" && r.ok)
              ? { volume: SAFE_PICTURE_DEFAULTS.volume }
              : {}),
          };

    invalidateDdcCache();
    invalidateStateProbeCaches(ctx.runtime);
    const durationMs = Date.now() - startedAt;
    logger.info("ddc", "picture.reset", `Reset picture settings to defaults (${transport})`, {
      durationMs,
      meta: { transport, stepsOk: results.filter((r) => r.ok).length },
    });
    emitEvent("state_changed", { reason: "picture_reset", transport });
    return {
      ok: true as const,
      transport,
      values: appliedValues,
      results,
      durationMs,
    };
  });
}

async function executeConfigReset(
  ctx: AppContext,
  request: Request,
  server: Parameters<AppContext["resolvePeerIp"]>[1],
  body: { scope?: "display" | "all"; profileId?: string } | undefined,
  set: { status?: number | string }
) {
  const { auth, checkDisplay, kvm, logger, emitEvent, requireStepUp, resolvePeerIp, runtime, store } = ctx;
  const peerIp = resolvePeerIp(request, server);
  const clientIp = auth.extractClientIp(request, peerIp);
  const authCtx = auth.authenticateRequest(request, peerIp);
  const stepErr = requireStepUp(authCtx, set);
  if (stepErr) return stepErr;

  const cur = store.read();
  const profiles = loadCommunityProfiles();
  let targetProfile = body?.profileId ? profiles.find((p) => p.id === body.profileId) ?? null : null;
  if (!targetProfile) {
    const display = await checkDisplay();
    const matched = matchMonitorProfile({
      displayName: resolveEffectiveDisplayName(display.name, cur.monitorName),
      edidPnp: display.edidPnp,
      edidProductCode: display.edidProductCode,
      configuredProfileId: cur.profileId,
      capabilitiesRaw: runtime.cachedCaps?.capabilities,
      ddcResponsive: true,
      profiles,
    });
    targetProfile =
      matched.tier <= 2
        ? matched.profile
        : profiles.find((p) => p.id === cur.profileId) ?? matched.profile;
  }

  const scope = body?.scope === "all" ? "all" : "display";
  const next = store.update((latest) => buildDisplayConfigResetPatch(latest, targetProfile, { scope }));
  invalidateStateProbeCaches(ctx.runtime);

  if (cur.split.layout !== next.split.layout) {
    await kvm.writeConfigs(next.split, next.modules.kvmProvider);
  }

  logger.info("system", "config.reset", `Reset ${scope} settings to ${next.profileId} defaults`, {
    meta: { scope, profileId: next.profileId },
  });
  auth.audit.record({
    kind: "config_reset",
    ok: true,
    clientIp,
    sidPrefix: authCtx.session?.sid.slice(0, 8),
    detail: `${scope}:${next.profileId}`,
  });
  emitEvent("state_changed", { reason: "config_reset", scope, profileId: next.profileId });
  return {
    ok: true as const,
    scope,
    profileId: next.profileId,
    config: redactConfig(next),
  };
}

/**
 * Safe picture & display configuration reset routes (never bypasses factory-reset VCP blocklist).
 */
export function createResetRoutes(ctx: AppContext) {
  return new Elysia({ prefix: "/api" })
    .post(
      "/display/reset-picture",
      ({ body, set }) => executePictureReset(ctx, body ?? undefined, set),
      {
        body: t.Optional(
          t.Object({
            serviceIndex: t.Optional(t.Integer({ minimum: 0, maximum: 7 })),
            displayId: t.Optional(t.String({ maxLength: 64 })),
            syncAllDisplays: t.Optional(t.Boolean()),
          })
        ),
      }
    )
    .post(
      "/config/reset",
      ({ request, body, set, server }) =>
        executeConfigReset(ctx, request, server, body ?? undefined, set),
      {
        body: t.Optional(
          t.Object({
            scope: t.Optional(t.Union([t.Literal("display"), t.Literal("all")])),
            profileId: t.Optional(t.String({ maxLength: 64 })),
          })
        ),
      }
    );
}
