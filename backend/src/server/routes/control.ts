import { Elysia, t } from "elysia";
import {
  DANGEROUS_VCP_CODES,
  parseIntStrict,
  redactConfig,
  toHexByte,
  type MonitorConfig,
} from "../../config";
import { statusServiceIdxFrom, type AppContext } from "../context";
import { executeModeSwitch } from "../mode-orchestrator";

export function createControlRoutes(ctx: AppContext) {
  const {
    ddc,
    kvm,
    store,
    logger,
    auth,
    checkUsb,
    checkDisplays,
    waitMs,
    emitEvent,
    emitProgress,
    runtime,
    resolvePeerIp,
    requireStepUp,
    invalidateDdcCache,
    markLocalDdcAlive,
    readBestVcp,
    writeBestVcp,
  } = ctx;

  return new Elysia({ prefix: "/api" })
    .get("/capabilities", async ({ query }) => {
      const force = query.refresh === "1";
      const svc =
        typeof query.service === "string" && /^\d+$/.test(query.service) ? query.service : "";
      if (!svc && !force && runtime.cachedCaps && Date.now() - runtime.cachedCaps.fetchedAt < 300_000) {
        return { ok: true, capabilities: runtime.cachedCaps.capabilities, cached: true };
      }
      const res = await ddc.run(svc ? ["caps", "--service", svc] : ["caps"]);
      if (!svc && res.ok && typeof res.capabilities === "string") {
        runtime.cachedCaps = { capabilities: res.capabilities, fetchedAt: Date.now() };
      }
      return res;
    })
    .get("/vcp/:code", async ({ params, query, set }) => {
      const code = parseIntStrict(params.code, 0, 255);
      if (code === null) {
        set.status = 400;
        return { ok: false, error: "invalid_vcp_code" };
      }
      const hex = toHexByte(code);
      const svc =
        typeof query.service === "string" && /^\d+$/.test(query.service) ? query.service : "";
      if (svc && svc !== "0") {
        const local = await ddc.run(["get", hex, "--service", svc]);
        if (local.ok !== false && typeof local.current === "number") return local;
        set.status = 502;
        return local;
      }
      const r = await readBestVcp(store.read(), hex, { timeoutMs: 1200 });
      if (r.ok) {
        return r.via === "local" && r.raw
          ? r.raw
          : {
              ok: true,
              code: hex,
              current: r.current,
              max: r.max,
              via: r.via,
            };
      }
      set.status = 502;
      return r.raw ?? { ok: false, error: r.error ?? "ddc_read_failed" };
    })
    .post(
      "/vcp",
      async ({ body, set }) => {
        const code = parseIntStrict(body.code, 0, 255);
        const value = parseIntStrict(body.value, 0, 65535);
        if (code === null || value === null) {
          set.status = 400;
          return { ok: false, error: "invalid_vcp_or_value" };
        }
        if (DANGEROUS_VCP_CODES.has(code)) {
          logger.warn("ddc", "vcp.blocked", `Blocked factory-reset VCP ${toHexByte(code)}`, {
            meta: { code: toHexByte(code), value },
          });
          set.status = 400;
          return {
            ok: false,
            error: "blocked_reset_vcp",
            message: `Factory-reset VCP ${toHexByte(code)} is unconditionally blocked.`,
          };
        }
        const startedAt = Date.now();
        invalidateDdcCache();
        const cfg = store.read();
        const written = await writeBestVcp(cfg, toHexByte(code), value, {
          serviceIndex: body.serviceIndex,
        });
        const res: Record<string, unknown> = written.ok
          ? written.via === "local" && written.raw
            ? written.raw
            : { ok: true, code: toHexByte(code), written: value, via: written.via }
          : (written.raw ?? { ok: false, error: written.error ?? "ddc_failed" });

        let syncedCount = res.ok ? 1 : 0;
        if (code === 0x10 && body.syncAllDisplays === true) {
          const allDisplays = await checkDisplays();
          for (const disp of allDisplays) {
            if (disp.asleep || disp.mirrored) continue;
            if (
              typeof body.serviceIndex === "number" &&
              disp.serviceIndex === body.serviceIndex
            ) {
              continue;
            }
            if (
              body.serviceIndex === undefined &&
              typeof statusServiceIdxFrom(written.raw) === "number" &&
              disp.serviceIndex === statusServiceIdxFrom(written.raw)
            ) {
              continue;
            }
            if (disp.ddcSupported && disp.serviceIndex !== null) {
              const r = await ddc.run([
                "set",
                "0x10",
                String(value),
                "--service",
                String(disp.serviceIndex),
              ]);
              if (r.ok !== false) syncedCount++;
            } else {
              const r = await ddc.run(["gamma-set", String(value), "--display", disp.id]);
              if (r.ok !== false) syncedCount++;
            }
          }
        }

        invalidateDdcCache();
        const durationMs = Date.now() - startedAt;
        const isSlider = code === 0x10 || code === 0x12 || code === 0x62;
        if (!res.ok || !isSlider) {
          logger.record({
            level: res.ok ? "info" : "error",
            category: "ddc",
            action: "vcp.set",
            ok: Boolean(res.ok),
            durationMs,
            message: res.ok
              ? `Set VCP ${toHexByte(code)} = ${value}`
              : `Failed VCP ${toHexByte(code)} = ${value}: ${String(res.error ?? "ddc_failed")}`,
            meta: { code: toHexByte(code), value, error: res.error },
          });
        }
        if (!res.ok && syncedCount === 0) set.status = 502;
        else emitEvent("vcp_confirmed", { code: toHexByte(code), value });
        return {
          ...res,
          ok: Boolean(res.ok || syncedCount > 0),
          ...(body.syncAllDisplays ? { syncedCount } : {}),
          durationMs,
        };
      },
      {
        body: t.Object({
          code: t.Union([t.String(), t.Number()]),
          value: t.Union([t.String(), t.Number()]),
          serviceIndex: t.Optional(t.Integer({ minimum: 0, maximum: 7 })),
          syncAllDisplays: t.Optional(t.Boolean()),
        }),
      }
    )
    .post(
      "/mode/:modeId",
      async ({ params, query, body, set }) =>
        executeModeSwitch(
          ctx,
          params.modeId,
          {
            inputVcp: body?.inputVcp,
            syncQuery: typeof query.sync === "string" ? query.sync : undefined,
            syncBody: body?.sync,
          },
          set
        ),
      {
        body: t.Optional(
          t.Object({
            inputVcp: t.Optional(t.Union([t.Number(), t.String()])),
            sync: t.Optional(t.Boolean()),
          })
        ),
      }
    )
    .post(
      "/usb-route",
      async ({ body, set }) => {
        const startedAt = Date.now();
        invalidateDdcCache();
        const config = store.read();
        emitProgress(`usb:${body.target}`, "routing_usb", startedAt);

        const sendVcpWithRelay = async (
          codeHex: string,
          value: number
        ): Promise<{ ok: boolean; error?: string }> => {
          const wr = await writeBestVcp(config, codeHex, value);
          if (wr.ok) return { ok: true };
          if (wr.peerError) {
            logger.warn("relay", "relay.usb_vcp_error", `Peer Relay USB VCP ${codeHex}=${value} failed: ${wr.peerError}`, {
              ok: false,
              durationMs: wr.peerDurationMs,
              meta: { code: codeHex, value, error: wr.peerError, localError: wr.localError },
            });
          }
          return { ok: false, error: wr.error ?? "ddc_failed" };
        };

        const sendConfiguredUsbVcp = async (modeCfg: MonitorConfig["modes"]["mac"]) => {
          if (!modeCfg.usbVcp || modeCfg.usbValue === null || modeCfg.usbValue === undefined) {
            return false;
          }
          const code = parseIntStrict(modeCfg.usbVcp, 0, 255);
          if (code === null || DANGEROUS_VCP_CODES.has(code)) return false;
          const r = await sendVcpWithRelay(toHexByte(code), modeCfg.usbValue);
          return r.ok;
        };

        if (body.target === "mac") {
          const usbVcpSent = await sendConfiguredUsbVcp(config.modes.mac);
          const bounceInput = config.modes.mac.usbBounceInputVcp ?? 16;
          const finalInput =
            parseIntStrict(body.returnToInput, 0, 255) ?? config.modes.mac.inputVcp;

          const r1 = await sendVcpWithRelay("0x60", bounceInput);
          if (!r1.ok) {
            const durationMs = Date.now() - startedAt;
            logger.error("usb", "usb.route", "Failed USB bounce to Primary Host", {
              durationMs,
              meta: { target: "mac", error: r1.error },
            });
            set.status = 502;
            return { ok: false, moved: false, error: String(r1.error ?? "usb_bounce_failed") };
          }

          let hubAttached = false;
          await waitMs(700);
          for (let i = 0; i < 12; i++) {
            const hub = await checkUsb();
            if (hub.hubAttachedToMac) {
              hubAttached = true;
              break;
            }
            await waitMs(320);
          }

          if (finalInput !== bounceInput) {
            await sendVcpWithRelay("0x60", finalInput);
          }

          const finalHub = await checkUsb();
          const moved = hubAttached || finalHub.hubAttachedToMac;
          const durationMs = Date.now() - startedAt;
          logger.record({
            level: moved ? "info" : "warn",
            category: "usb",
            action: "usb.route",
            ok: moved,
            durationMs,
            message: moved
              ? "USB hub routed to Primary Host"
              : "USB hub stayed on Peer Host (OSD KVM locked)",
            meta: { target: "mac", usbVcpSent, moved, peripherals: finalHub.peripherals.length },
          });
          emitEvent("state_changed", { reason: "usb_route", target: "mac", moved });
          return {
            ok: true,
            target: "mac" as const,
            bouncedVia: toHexByte(bounceInput),
            finalInputHex: toHexByte(finalInput),
            hubAttachedToMac: finalHub.hubAttachedToMac,
            usbVcpSent,
            moved,
            reason: moved ? undefined : "osd_kvm_locked_on_windows",
            usbHub: finalHub,
            durationMs,
          };
        }

        const usbVcpSent = await sendConfiguredUsbVcp(config.modes.windows);
        const winInput = config.modes.windows.inputVcp ?? 17;
        const returnTo = parseIntStrict(body.returnToInput, 0, 255);
        const bounceInput =
          config.modes.windows.usbBounceInputVcp ??
          config.modes.mac.usbBounceInputVcp ??
          (config.modes.mac.inputVcp !== winInput ? config.modes.mac.inputVcp : null);
        let bouncedVia: string | undefined;

        // Trigger a real input edge transition when already on peer video input so OSD KVM=Auto re-routes USB
        if (!usbVcpSent && typeof bounceInput === "number" && bounceInput !== winInput) {
          const probe = await readBestVcp(config, "0x60", { timeoutMs: 1800 });
          let curIn = typeof probe.current === "number" ? probe.current : null;
          if (curIn === null && runtime.lastConfirmedMode === "windows") {
            curIn = winInput;
          }
          if (curIn === winInput) {
            const bounceStep = await sendVcpWithRelay("0x60", bounceInput);
            if (bounceStep.ok) {
              bouncedVia = toHexByte(bounceInput);
              await waitMs(650);
            }
          }
        }

        const rWin = await sendVcpWithRelay("0x60", winInput);
        if (!rWin.ok) {
          invalidateDdcCache();
          const durationMs = Date.now() - startedAt;
          logger.error("usb", "usb.route", "Failed routing USB to Peer Host", {
            durationMs,
            meta: { target: "windows", error: rWin.error },
          });
          set.status = 502;
          return { ok: false, moved: false, error: String(rWin.error ?? "usb_win_failed") };
        }

        let movedToWin = false;
        await waitMs(600);
        for (let i = 0; i < 6; i++) {
          const hub = await checkUsb();
          if (!hub.hubAttachedToMac) {
            movedToWin = true;
            break;
          }
          await waitMs(300);
        }

        if (returnTo !== null && returnTo !== winInput) {
          await sendVcpWithRelay("0x60", returnTo);
        }
        invalidateDdcCache();
        const finalHub = await checkUsb();
        const moved = movedToWin || !finalHub.hubAttachedToMac;
        const durationMs = Date.now() - startedAt;
        logger.record({
          level: moved ? "info" : "warn",
          category: "usb",
          action: "usb.route",
          ok: moved,
          durationMs,
          message: moved
            ? "USB hub routed to Peer Host"
            : "USB hub stayed locked on Primary Host (check monitor OSD KVM=Auto & USB-B cable)",
          meta: {
            target: "windows",
            usbVcpSent,
            ...(bouncedVia ? { bouncedVia } : {}),
            moved,
            peripherals: finalHub.peripherals.length,
          },
        });
        emitEvent("state_changed", { reason: "usb_route", target: "windows", moved });
        return {
          ok: true,
          target: "windows" as const,
          ...(bouncedVia ? { bouncedVia } : {}),
          finalInputHex: toHexByte(returnTo ?? winInput),
          hubAttachedToMac: finalHub.hubAttachedToMac,
          usbVcpSent,
          moved,
          reason: moved ? undefined : "osd_kvm_locked_on_mac",
          usbHub: finalHub,
          durationMs,
        };
      },
      {
        body: t.Object({
          target: t.Union([t.Literal("mac"), t.Literal("windows")]),
          returnToInput: t.Optional(t.Union([t.Number(), t.String()])),
        }),
      }
    )
    .post(
      "/macro",
      async ({ body, set }) => {
        const startedAt = Date.now();
        invalidateDdcCache();
        const config = store.read();
        const results: Array<Record<string, unknown>> = [];
        for (const act of body.actions) {
          const code = parseIntStrict(act.vcp, 0, 255);
          const value = parseIntStrict(act.value, 0, 65535);
          if (code === null || value === null) {
            set.status = 400;
            return { ok: false, error: "invalid_action_entry" };
          }
          if (DANGEROUS_VCP_CODES.has(code)) {
            set.status = 400;
            return { ok: false, error: "blocked_reset_vcp" };
          }
          const wr = await writeBestVcp(config, toHexByte(code), value, {
            serviceIndex: body.serviceIndex,
          });
          const r = wr.ok
            ? wr.via === "local" && wr.raw
              ? wr.raw
              : { ok: true, code: toHexByte(code), written: value, via: wr.via }
            : (wr.raw ?? { ok: false, error: wr.error ?? "ddc_failed" });
          results.push(r);
          if (act.delayMs && act.delayMs > 0) {
            await waitMs(Math.min(act.delayMs, 2000));
          }
        }
        const ok = results.every((r) => r.ok !== false);
        invalidateDdcCache();
        const durationMs = Date.now() - startedAt;
        logger.record({
          level: ok ? "info" : "error",
          category: "ddc",
          action: "macro.run",
          ok,
          durationMs,
          message: ok
            ? `Applied preset macro (${body.actions.length} steps)`
            : `Preset macro failed (${body.actions.length} steps)`,
          meta: { steps: body.actions.length },
        });
        if (ok) emitEvent("state_changed", { reason: "macro" });
        return { ok, results, durationMs };
      },
      {
        body: t.Object({
          actions: t.Array(
            t.Object({
              vcp: t.Union([t.String(), t.Number()]),
              value: t.Union([t.Number(), t.String()]),
              delayMs: t.Optional(t.Number({ minimum: 0, maximum: 2000 })),
            }),
            { minItems: 1, maxItems: 12 }
          ),
          serviceIndex: t.Optional(t.Integer({ minimum: 0, maximum: 7 })),
        }),
      }
    )
    .post("/scan", async ({ set }) => {
      const res = await ddc.run(["scan"]);
      if (!res.ok) set.status = 502;
      return res;
    })
    .get("/config", () => ({ ok: true as const, config: redactConfig(store.read()) }))
    .put(
      "/config",
      async ({ request, body, set, server }) => {
        const prev = store.read();
        const patch = body as Partial<MonitorConfig>;
        const securitySensitiveChanged =
          (patch.publicHost !== undefined && patch.publicHost !== prev.publicHost) ||
          (patch.securityTier !== undefined && patch.securityTier !== prev.securityTier) ||
          (patch.authAccess !== undefined &&
            (patch.authAccess.autoUnlockLocalhost !== prev.authAccess.autoUnlockLocalhost ||
              patch.authAccess.autoUnlockLan !== prev.authAccess.autoUnlockLan)) ||
          (patch.peerRelay !== undefined &&
            (patch.peerRelay.enabled !== prev.peerRelay.enabled ||
              (patch.peerRelay.windowsUrl ?? prev.peerRelay.windowsUrl) !==
                prev.peerRelay.windowsUrl ||
              Boolean(patch.peerRelay.token))) ||
          (patch.primaryRelay !== undefined &&
            (patch.primaryRelay.enabled !== (prev.primaryRelay?.enabled ?? false) ||
              (patch.primaryRelay.url ?? prev.primaryRelay?.url ?? "") !==
                (prev.primaryRelay?.url ?? "") ||
              Boolean(patch.primaryRelay.token)));
        if (securitySensitiveChanged) {
          const authCtx = auth.authenticateRequest(request, resolvePeerIp(request, server));
          const stepErr = requireStepUp(authCtx, set);
          if (stepErr) return stepErr;
        }
        const next = store.patch(patch);
        if (
          prev.peerRelay.enabled !== next.peerRelay.enabled ||
          prev.peerRelay.windowsUrl !== next.peerRelay.windowsUrl ||
          (prev.primaryRelay?.enabled ?? false) !== (next.primaryRelay?.enabled ?? false) ||
          (prev.primaryRelay?.url ?? "") !== (next.primaryRelay?.url ?? "")
        ) {
          markLocalDdcAlive();
          invalidateDdcCache();
        }

        const splitChanged =
          prev.split.layout !== next.split.layout ||
          prev.split.swapCmdCtrlOnWindows !== next.split.swapCmdCtrlOnWindows ||
          prev.split.deskflowPort !== next.split.deskflowPort ||
          prev.split.macScreenName !== next.split.macScreenName ||
          prev.split.windowsScreenName !== next.split.windowsScreenName;

        if (splitChanged) {
          const kvmProviderOpt =
            next.modules.kvmProvider !== "deskflow"
              ? { provider: next.modules.kvmProvider }
              : {};
          await kvm.writeConfigs(next.split, next.modules.kvmProvider);
          const status =
            next.modules.kvmProvider !== "deskflow"
              ? await kvm.getStatus(next.split, next.modules.kvmProvider)
              : await kvm.getStatus(next.split);
          if (status.serverRunning) {
            await kvm.restart(next.split, {
              windowsSshAlias: next.audio.windowsSshAlias,
              peerRelay: next.peerRelay,
              ...kvmProviderOpt,
            });
          }
        }

        logger.info("system", "config.update", "Updated PaneDeck configuration", {
          meta: {
            splitChanged,
            autoStartDeskflowOnSplit: next.split.autoStartDeskflowOnSplit,
            peerRelayEnabled: next.peerRelay.enabled,
          },
        });
        emitEvent("state_changed", { reason: "config_update" });

        return { ok: true as const, config: redactConfig(next) };
      },
      {
        body: t.Record(t.String(), t.Any()),
      }
    );
}
