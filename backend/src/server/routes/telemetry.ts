import { Elysia, t } from "elysia";
import {
  normalizeAllowedPeerUrl,
  redactConfig,
  sanitizeVidPid,
} from "../../config";
import {
  checkPeerHealth,
  computePbpDetected,
  getNetworkUrls,
  inspectConnectedDisplays,
  type ConnectedDisplay,
  type DdcStatusResponse,
} from "../../ddc";
import { matchMonitorProfile } from "../../profiles";
import {
  hostLabel,
  isPbpVcpActive,
  type ActiveMode,
  type AppContext,
} from "../context";

export function createTelemetryRoutes(ctx: AppContext) {
  const {
    deps,
    fetchImpl,
    platform,
    ddc,
    kvm,
    audio,
    port,
    store,
    logger,
    auth,
    checkUsb,
    checkDisplay,
    checkDisplays,
    discoverPeers,
    emitEvent,
    runtime,
    resolvePeerIp,
    requireStepUp,
    invalidateDdcCache,
    isPeerRelayConfigured,
    isLocalDdcSilentFast,
    markLocalDdcSilent,
    markLocalDdcAlive,
    syncDisplaySignature,
    readPeerVcpBatch,
  } = ctx;

  return new Elysia({ prefix: "/api" })
    .get("/state", async ({ query }) => {
      const full = query.full === "1";
      const forceFreshDdc = query.fresh === "1";
      const svc = typeof query.service === "string" && /^\d+$/.test(query.service) ? query.service : "";
      const stateKey = `${full ? "full" : "fast"}:${svc}`;
      const existing = runtime.inflightState.get(stateKey);
      if (existing) {
        return existing;
      }

      const task = (async () => {
        const startedAt = Date.now();
        const ddcArgs = full ? ["status"] : ["status", "--fast"];
        if (svc) ddcArgs.push("--service", svc);
        const config = store.read();

        const timed = async <T,>(fn: () => Promise<T>): Promise<{ value: T; ms: number }> => {
          const t0 = Date.now();
          const value = await fn();
          return { value, ms: Date.now() - t0 };
        };

        const readFastDdc = async (): Promise<Record<string, unknown>> => {
          if (!full && !forceFreshDdc && isLocalDdcSilentFast(config)) {
            return { ok: false, responsive: false, skippedLocal: true };
          }
          if (
            !full &&
            !forceFreshDdc &&
            runtime.cachedFastDdc &&
            runtime.cachedFastDdc.key === stateKey &&
            Date.now() - runtime.cachedFastDdc.at < 1200
          ) {
            return runtime.cachedFastDdc.value;
          }
          const res = await ddc.run(ddcArgs);
          if (!full && res.ok !== false) {
            runtime.cachedFastDdc = { key: stateKey, value: res, at: Date.now() };
          }
          return res;
        };

        const readDisplaysState = async (): Promise<ConnectedDisplay[]> => {
          const skipProbe = isLocalDdcSilentFast(config);
          const dispKey = skipProbe ? "noprobeddc" : "probe";
          if (
            !full &&
            !forceFreshDdc &&
            runtime.cachedDisplays &&
            runtime.cachedDisplays.key === dispKey &&
            Date.now() - runtime.cachedDisplays.at < 15_000
          ) {
            return runtime.cachedDisplays.value;
          }
          const list = deps.displaysInspector
            ? await deps.displaysInspector()
            : deps.displayInspector
              ? await checkDisplays()
              : await inspectConnectedDisplays(ddc, { skipDdcProbe: skipProbe });
          if (!full) {
            runtime.cachedDisplays = { key: dispKey, value: list, at: Date.now() };
          }
          return list;
        };

        const [ddcR, usbR, dispR, dispsR, peerR, kvmR, audioR] = await Promise.all([
          timed(readFastDdc),
          timed(() => checkUsb()),
          timed(() => checkDisplay()),
          timed(readDisplaysState),
          timed(() => checkPeerHealth(config.peerRelay, fetchImpl)),
          timed(() =>
            config.modules.kvmProvider !== "deskflow"
              ? kvm.getStatus(config.split, config.modules.kvmProvider)
              : kvm.getStatus(config.split)
          ),
          timed(() => audio.getStatus(config.audio)),
        ]);

        let status = ddcR.value as unknown as DdcStatusResponse;
        const usbHub = usbR.value;
        let display = dispR.value;
        let displays = dispsR.value;
        const peerHealth = peerR.value;
        const kvmStatus = {
          ...kvmR.value,
          provider: kvmR.value.provider ?? config.modules.kvmProvider,
        };
        const audioStatus = {
          ...audioR.value,
          provider: audioR.value.provider ?? config.modules.audioProvider,
        };
        const skippedLocal = Boolean((ddcR.value as Record<string, unknown>).skippedLocal);
        let attemptedLocal = !skippedLocal;
        delete (ddcR.value as Record<string, unknown>).skippedLocal;

        const requestedSvc = svc ? Number.parseInt(svc, 10) : null;
        const selectedDisp =
          (requestedSvc !== null
            ? displays.find((d) => d.serviceIndex === requestedSvc || d.index === requestedSvc)
            : displays.find((d) => d.isMain && !d.builtin) ??
              displays.find((d) => !d.builtin) ??
              displays[0]) ?? null;

        if (selectedDisp && (requestedSvc !== null || !deps.displayInspector)) {
          const selW = selectedDisp.pixelWidth ?? display.pixelWidth;
          const selH = selectedDisp.pixelHeight ?? display.pixelHeight;
          display = {
            ...display,
            name: selectedDisp.name,
            resolution:
              selectedDisp.pixelWidth && selectedDisp.pixelHeight
                ? `${selectedDisp.pixelWidth} × ${selectedDisp.pixelHeight}`
                : display.resolution,
            refreshHz: selectedDisp.refreshHz ?? display.refreshHz,
            asleep: selectedDisp.asleep,
            pixelWidth: selW,
            pixelHeight: selH,
            mirrored: selectedDisp.mirrored,
            pbpDetected: computePbpDetected({
              asleep: selectedDisp.asleep,
              pixelWidth: selW,
              pixelHeight: selH,
            }),
            edidPnp: selectedDisp.edidPnp ?? display.edidPnp,
            edidProductCode: selectedDisp.modelHex ?? display.edidProductCode,
            aspectRatio: selectedDisp.aspectRatio || display.aspectRatio,
          };
        }

        syncDisplaySignature(display);

        if (!peerHealth.reachable || !isLocalDdcSilentFast(config)) {
          if (!peerHealth.reachable) {
            markLocalDdcAlive();
          }
          if (skippedLocal) {
            attemptedLocal = true;
            const tFallback = Date.now();
            const fallbackLocal = await ddc.run(ddcArgs);
            ddcR.ms += Date.now() - tFallback;
            status = fallbackLocal as unknown as DdcStatusResponse;
          }
        }

        if (status.ok && attemptedLocal) {
          markLocalDdcAlive();
          status.via = "local";
          delete status.error;
        }

        const pbpKey = config.split.pbpOnVcp?.trim().toUpperCase().replace(/^0X/, "0x");
        if (
          !status.ok &&
          isPeerRelayConfigured(config) &&
          peerHealth.reachable
        ) {
          const peerCached =
            !full &&
            !forceFreshDdc &&
            runtime.cachedFastDdc &&
            runtime.cachedFastDdc.key === `peer:${stateKey}` &&
            Date.now() - runtime.cachedFastDdc.at < 1200
              ? runtime.cachedFastDdc.value
              : null;
          if (peerCached) {
            Object.assign(status, peerCached);
            delete status.error;
          } else {
            const codes = ["0x60", "0x10", "0x12", "0x62", "0x14", "0xDC", "0x8D"];
            if (pbpKey && !codes.includes(pbpKey)) {
              codes.push(pbpKey);
            }
            const values = await readPeerVcpBatch(config, codes, 1800);
            if (values?.["0x60"]) {
              if (attemptedLocal) {
                markLocalDdcSilent();
              }
              status.ok = true;
              status.responsive = true;
              status.via = "windows-relay";
              status.values = values;
              delete status.error;
              if (!full) {
                runtime.cachedFastDdc = {
                  key: `peer:${stateKey}`,
                  value: {
                    ok: true,
                    responsive: true,
                    via: "windows-relay",
                    values,
                  },
                  at: Date.now(),
                };
              }
            } else if (!attemptedLocal) {
              markLocalDdcAlive();
              const fallbackLocal = await ddc.run(ddcArgs);
              status = fallbackLocal as unknown as DdcStatusResponse;
              if (status.ok) {
                status.via = "local";
                delete status.error;
              }
            }
          }
        }

        const primaryExtId =
          (requestedSvc === 0
            ? displays.find((d) => !d.builtin && (d.serviceIndex === 0 || d.index === 0))?.id
            : null) ??
          selectedDisp?.id ??
          displays.find((d) => !d.builtin && d.isMain)?.id ??
          displays.find((d) => !d.builtin)?.id ??
          null;
        if (
          status.ok &&
          status.via === "windows-relay" &&
          (requestedSvc === null || requestedSvc === 0) &&
          primaryExtId
        ) {
          displays = displays.map((d) =>
            d.id === primaryExtId && !d.builtin && !d.ddcSupported
              ? { ...d, ddcSupported: true, transport: "windows-relay" }
              : d
          );
        }

        const matchedProfile = matchMonitorProfile({
          displayName: display.name || config.monitorName,
          edidPnp: display.edidPnp,
          edidProductCode: display.edidProductCode,
          capabilitiesRaw: runtime.cachedCaps?.capabilities,
          ddcResponsive: status.responsive !== false && status.ok,
        });
        const dynamicPbp = computePbpDetected(display, matchedProfile.profile);
        if (!display.pbpDetected && dynamicPbp) {
          display = { ...display, pbpDetected: true };
        }

        const currentInput = status.values?.["0x60"]?.current ?? null;
        const pbpVal = pbpKey ? status.values?.[pbpKey]?.current : undefined;
        const pbpExplicitlyOff =
          typeof pbpVal === "number" &&
          config.split.pbpOffValue !== null &&
          pbpVal === config.split.pbpOffValue;
        let activeMode: ActiveMode = null;

        if (
          isPbpVcpActive(config.split, status.values) ||
          (!display.asleep && !pbpExplicitlyOff && display.pbpDetected)
        ) {
          activeMode = "split";
          runtime.lastConfirmedMode = "split";
        } else if (currentInput !== null) {
          if (
            currentInput === config.modes.mac.inputVcp ||
            (typeof config.modes.mac.usbBounceInputVcp === "number" &&
              currentInput === config.modes.mac.usbBounceInputVcp)
          ) {
            activeMode = "mac";
            runtime.lastConfirmedMode = "mac";
          } else if (currentInput === config.modes.windows.inputVcp) {
            activeMode = "windows";
            runtime.lastConfirmedMode = "windows";
          }
        } else if (
          !status.ok &&
          !display.asleep &&
          display.physicalCount > 0 &&
          usbHub.hubAttachedToMac
        ) {
          activeMode = "mac";
          runtime.lastConfirmedMode = "mac";
        } else if (
          !status.ok &&
          (display.asleep || display.physicalCount === 0) &&
          (runtime.lastConfirmedMode === "windows" || !usbHub.hubAttachedToMac)
        ) {
          // IOAVService DDC goes silent when switched to peer HDMI; preserve last honest mode
          activeMode = "windows";
        }

        const resolvedServiceIndex =
          requestedSvc !== null
            ? requestedSvc
            : selectedDisp?.serviceIndex ??
              (typeof status.serviceIndex === "number" ? status.serviceIndex : null);

        const totalMs = Date.now() - startedAt;
        logger.observeStateFetch(totalMs);
        const timings = {
          totalMs,
          ddcMs: ddcR.ms,
          displayMs: dispR.ms,
          usbMs: usbR.ms,
          kvmMs: kvmR.ms,
          audioMs: audioR.ms,
          peerMs: peerR.ms,
        };

        if (totalMs > 1200) {
          logger.warn("system", "state.slow", `Slow /api/state poll (${totalMs}ms)`, {
            ok: true,
            durationMs: totalMs,
            meta: timings,
          });
        }

        return {
          ok: true as const,
          timestamp: new Date().toISOString(),
          host: hostLabel(),
          urls: {
            publicHost: config.publicHost,
            ...getNetworkUrls(port),
          },
          activeMode,
          syncState: runtime.activeSyncState,
          matchedProfile,
          peerHealth,
          display,
          displays,
          selectedServiceIndex: resolvedServiceIndex,
          usbHub,
          kvm: kvmStatus,
          audio: audioStatus,
          ddc: status,
          timings,
          config: redactConfig(config),
        };
      })();

      runtime.inflightState.set(stateKey, task as Promise<Record<string, unknown>>);
      try {
        return await task;
      } finally {
        runtime.inflightState.delete(stateKey);
      }
    })
    .get("/displays", async () => ({
      ok: true as const,
      displays: await checkDisplays(),
    }))
    .post(
      "/display/gamma",
      async ({ body, set }) => {
        const startedAt = Date.now();
        const brightness = Math.max(0, Math.min(100, Math.round(body.brightness)));
        const args = body.displayId
          ? ["gamma-set", String(brightness), "--display", body.displayId]
          : ["gamma-set", String(brightness)];
        const res = await ddc.run(args);
        const durationMs = Date.now() - startedAt;
        if (res.ok === false) {
          set.status = 502;
          return { ...res, durationMs };
        }
        emitEvent("vcp_confirmed", { code: "0x10", value: brightness, via: "software-gamma" });
        return { ...res, ok: true, brightness, durationMs };
      },
      {
        body: t.Object({
          brightness: t.Number({ minimum: 0, maximum: 100 }),
          displayId: t.Optional(t.String({ maxLength: 64 })),
        }),
      }
    )
    .get("/endpoints", async () => ddc.run(["list"]))
    .get("/usb-hub", async () => ({ ok: true as const, usbHub: await checkUsb() }))
    .get("/platform", async () => {
      const config = store.read();
      const audioInv = await (audio.listNativeOutputs?.() ?? platform.inspectAudioDevices());
      return {
        ok: true as const,
        platform: platform.platform,
        displayName: platform.displayName,
        modules: config.modules,
        usbHubBinding: config.usbHubBinding,
        kvmProviders: {
          deskflow: Boolean(platform.detectKvmBinary("deskflow")),
          inputLeap: Boolean(platform.detectKvmBinary("input-leap")),
        },
        audio: audioInv ?? { defaultOutput: "", outputs: [], inputs: [] },
      };
    })
    .get("/usb/devices", async () => ({
      ok: true as const,
      devices: await platform.inspectUsbDevices(),
      binding: store.read().usbHubBinding,
    }))
    .post(
      "/usb/learn",
      async ({ body, set }) => {
        const cur = store.read();
        if (body.clear) {
          const next = store.patch({ usbHubBinding: { vidPid: "" } });
          const usbHub = await platform.inspectUsbHub(next.usbHubBinding);
          emitEvent("state_changed", { reason: "usb_learn_cleared" });
          return {
            ok: true as const,
            usbHubBinding: next.usbHubBinding,
            usbHub,
            config: redactConfig(next),
          };
        }
        const cleanVidPid = sanitizeVidPid(body.vidPid);
        if (!cleanVidPid) {
          set.status = 400;
          return { ok: false, error: "invalid_vid_pid" };
        }
        const label =
          typeof body.label === "string" && body.label.trim()
            ? body.label.trim().slice(0, 64)
            : undefined;
        const next = store.patch({
          usbHubBinding: {
            vidPid: cleanVidPid,
            ...(label ? { label } : cur.usbHubBinding.label ? { label: cur.usbHubBinding.label } : {}),
          },
        });
        const usbHub = await platform.inspectUsbHub(next.usbHubBinding);
        logger.info("usb", "usb.learn", `Bound monitor USB hub VID:PID ${cleanVidPid}`, {
          meta: { vidPid: cleanVidPid, label, attached: usbHub.hubAttachedToMac },
        });
        emitEvent("state_changed", { reason: "usb_learn", vidPid: cleanVidPid });
        return {
          ok: true as const,
          usbHubBinding: next.usbHubBinding,
          usbHub,
          config: redactConfig(next),
        };
      },
      {
        body: t.Object({
          vidPid: t.Optional(t.String({ maxLength: 16 })),
          label: t.Optional(t.String({ maxLength: 64 })),
          clear: t.Optional(t.Boolean()),
        }),
      }
    )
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
    .post(
      "/audio/output",
      async ({ body, set }) => {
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
          const cur = store.read();
          store.patch({ audio: { ...cur.audio, outputDevice: selectedName } });
        }
        logger.info("audio", "audio.output_switch", `Switched OS audio output to ${selectedName}`, {
          meta: { previous: res.previous, selected: selectedName, persisted: Boolean(body.persist) },
        });
        emitEvent("state_changed", { reason: "audio_output", device: selectedName });
        return { ...res, selected: selectedName };
      },
      {
        body: t.Object({
          device: t.String({ minLength: 1, maxLength: 128 }),
          persist: t.Optional(t.Boolean()),
        }),
      }
    )
    .post("/display/mirror", async ({ set }) => {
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
    })
    .get("/peer/health", async () => {
      const config = store.read();
      return {
        ok: true as const,
        peerHealth: await checkPeerHealth(config.peerRelay, fetchImpl),
      };
    })
    .get("/peers/discover", async () => ({
      ok: true as const,
      peers: await discoverPeers(800),
    }))
    .post(
      "/peers/pair",
      async ({ request, body, set, server }) => {
        const authCtx = auth.authenticateRequest(request, resolvePeerIp(request, server));
        const stepErr = requireStepUp(authCtx, set);
        if (stepErr) return stepErr;
        const safeUrl = normalizeAllowedPeerUrl(body.url);
        if (!safeUrl) {
          set.status = 400;
          return { ok: false, error: "invalid_peer_url" };
        }
        const cur = store.read();
        const token = typeof body.token === "string" ? body.token.trim().slice(0, 128) : cur.peerRelay.token ?? "";
        const next = store.patch({
          peerRelay: {
            enabled: body.enabled ?? true,
            windowsUrl: safeUrl,
            token,
          },
        });
        markLocalDdcAlive();
        invalidateDdcCache();
        const peerHealth = await checkPeerHealth(next.peerRelay, fetchImpl);
        emitEvent("state_changed", { reason: "peer_paired", url: safeUrl });
        return {
          ok: true as const,
          peerHealth,
          config: redactConfig(next),
        };
      },
      {
        body: t.Object({
          url: t.String({ minLength: 1, maxLength: 128 }),
          token: t.Optional(t.String({ maxLength: 128 })),
          enabled: t.Optional(t.Boolean()),
        }),
      }
    );
}
