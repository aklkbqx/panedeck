import { redactConfig, type MonitorConfig } from "../../config";
import {
  checkPeerHealth,
  computePbpDetected,
  getNetworkUrls,
  inspectConnectedDisplays,
  type ConnectedDisplay,
  type DdcStatusResponse,
  type DisplaySummary,
  type PeerHealth,
  type UsbHubStatus,
} from "../../ddc";
import { matchMonitorProfile } from "../../profiles";
import { hostLabel, isPbpVcpActive, type ActiveMode, type AppContext } from "../context";

function applySelectedDisplay(
  display: DisplaySummary,
  selectedDisp: ConnectedDisplay | null,
  requestedSvc: number | null,
  hasDisplayInspector: boolean
): DisplaySummary {
  if (!selectedDisp || (requestedSvc === null && hasDisplayInspector)) return display;
  const selW = selectedDisp.pixelWidth ?? display.pixelWidth;
  const selH = selectedDisp.pixelHeight ?? display.pixelHeight;
  return {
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
    pbpDetected: computePbpDetected({ asleep: selectedDisp.asleep, pixelWidth: selW, pixelHeight: selH }),
    edidPnp: selectedDisp.edidPnp ?? display.edidPnp,
    edidProductCode: selectedDisp.modelHex ?? display.edidProductCode,
    aspectRatio: selectedDisp.aspectRatio || display.aspectRatio,
  };
}

async function resolveDdcWithPeerFallback(
  ctx: AppContext,
  opts: {
    config: MonitorConfig;
    ddcArgs: string[];
    status: DdcStatusResponse;
    skippedLocal: boolean;
    peerHealth: PeerHealth;
    requestedSvc: number | null;
    full: boolean;
    forceFreshDdc: boolean;
    stateKey: string;
    pbpKey: string | undefined;
  }
): Promise<{ status: DdcStatusResponse; extraDdcMs: number }> {
  const {
    ddc,
    runtime,
    isPeerRelayConfigured,
    isLocalDdcSilentFast,
    markLocalDdcSilent,
    markLocalDdcAlive,
    readPeerVcpBatch,
  } = ctx;
  let { status } = opts;
  let attemptedLocal = !opts.skippedLocal;
  let extraDdcMs = 0;

  if (!opts.peerHealth.reachable || !isLocalDdcSilentFast(opts.config)) {
    if (!opts.peerHealth.reachable) markLocalDdcAlive();
    if (opts.skippedLocal) {
      attemptedLocal = true;
      const t0 = Date.now();
      status = (await ddc.run(opts.ddcArgs)) as unknown as DdcStatusResponse;
      extraDdcMs += Date.now() - t0;
    }
  }

  const localValues = status.values ?? {};
  const localKeys = Object.keys(localValues);
  const isPrimaryQuery = opts.requestedSvc === null || opts.requestedSvc === 0;
  const localDegraded =
    isPrimaryQuery && status.ok && attemptedLocal && !localValues["0x10"] && localKeys.length <= 1;

  if (status.ok && attemptedLocal && !localDegraded) {
    markLocalDdcAlive();
    status.via = "local";
    delete status.error;
  }

  if ((!status.ok || localDegraded) && isPrimaryQuery && isPeerRelayConfigured(opts.config) && opts.peerHealth.reachable) {
    const peerCached =
      !opts.full &&
      !opts.forceFreshDdc &&
      runtime.cachedFastDdc &&
      runtime.cachedFastDdc.key === `peer:${opts.stateKey}` &&
      Date.now() - runtime.cachedFastDdc.at < 1200
        ? runtime.cachedFastDdc.value
        : null;
    if (peerCached) {
      Object.assign(status, peerCached);
      delete status.error;
      return { status, extraDdcMs };
    }
    const codes = ["0x60", "0x10", "0x12", "0x62", "0x14", "0xDC", "0x8D"];
    if (opts.pbpKey && !codes.includes(opts.pbpKey)) codes.push(opts.pbpKey);
    const values = await readPeerVcpBatch(opts.config, codes, 1800);
    const peerRichEnough =
      Boolean(values?.["0x60"]) &&
      (!localDegraded || Boolean(values?.["0x10"]) || Object.keys(values ?? {}).length > localKeys.length);
    if (peerRichEnough && values) {
      if (attemptedLocal) markLocalDdcSilent();
      status.ok = true;
      status.responsive = true;
      status.via = "windows-relay";
      status.values = values;
      delete status.error;
      if (!opts.full) {
        runtime.cachedFastDdc = {
          key: `peer:${opts.stateKey}`,
          value: { ok: true, responsive: true, via: "windows-relay", values },
          at: Date.now(),
        };
      }
      return { status, extraDdcMs };
    }
    if (localDegraded) {
      status.via = "local";
      delete status.error;
      return { status, extraDdcMs };
    }
    if (!attemptedLocal) {
      markLocalDdcAlive();
      status = (await ddc.run(opts.ddcArgs)) as unknown as DdcStatusResponse;
      if (status.ok) {
        status.via = "local";
        delete status.error;
      }
    }
  } else if (localDegraded) {
    status.via = "local";
    delete status.error;
  }

  return { status, extraDdcMs };
}

function resolveActiveMode(
  ctx: AppContext,
  config: MonitorConfig,
  status: DdcStatusResponse,
  display: DisplaySummary,
  usbHub: UsbHubStatus,
  pbpKey: string | undefined
): ActiveMode {
  const { runtime } = ctx;
  const currentInput = status.values?.["0x60"]?.current ?? null;
  const pbpVal = pbpKey ? status.values?.[pbpKey]?.current : undefined;
  const pbpExplicitlyOff =
    typeof pbpVal === "number" && config.split.pbpOffValue !== null && pbpVal === config.split.pbpOffValue;

  if (isPbpVcpActive(config.split, status.values) || (!display.asleep && !pbpExplicitlyOff && display.pbpDetected)) {
    runtime.lastConfirmedMode = "split";
    return "split";
  }
  if (currentInput !== null) {
    if (
      currentInput === config.modes.mac.inputVcp ||
      (typeof config.modes.mac.usbBounceInputVcp === "number" &&
        currentInput === config.modes.mac.usbBounceInputVcp)
    ) {
      runtime.lastConfirmedMode = "mac";
      return "mac";
    }
    if (currentInput === config.modes.windows.inputVcp) {
      runtime.lastConfirmedMode = "windows";
      return "windows";
    }
    return null;
  }
  if (!status.ok && !display.asleep && display.physicalCount > 0 && usbHub.hubAttachedToMac) {
    runtime.lastConfirmedMode = "mac";
    return "mac";
  }
  if (
    !status.ok &&
    (display.asleep || display.physicalCount === 0) &&
    (runtime.lastConfirmedMode === "windows" || !usbHub.hubAttachedToMac)
  ) {
    return "windows";
  }
  return null;
}

async function computeStateSnapshot(
  ctx: AppContext,
  opts: { full: boolean; forceFreshDdc: boolean; svc: string; stateKey: string }
) {
  const {
    deps,
    fetchImpl,
    ddc,
    kvm,
    audio,
    port,
    store,
    logger,
    checkUsb,
    checkDisplay,
    checkDisplays,
    runtime,
    isLocalDdcSilentFast,
    syncDisplaySignature,
  } = ctx;
  const startedAt = Date.now();
  const ddcArgs = opts.full ? ["status"] : ["status", "--fast"];
  if (opts.svc) ddcArgs.push("--service", opts.svc);
  const config = store.read();

  const timed = async <T,>(fn: () => Promise<T>): Promise<{ value: T; ms: number }> => {
    const t0 = Date.now();
    return { value: await fn(), ms: Date.now() - t0 };
  };

  const readFastDdc = async (): Promise<Record<string, unknown>> => {
    if (!opts.full && !opts.forceFreshDdc && isLocalDdcSilentFast(config)) {
      return { ok: false, responsive: false, skippedLocal: true };
    }
    if (
      !opts.full &&
      !opts.forceFreshDdc &&
      runtime.cachedFastDdc &&
      runtime.cachedFastDdc.key === opts.stateKey &&
      Date.now() - runtime.cachedFastDdc.at < 1200
    ) {
      return runtime.cachedFastDdc.value;
    }
    const res = await ddc.run(ddcArgs);
    if (!opts.full && res.ok !== false) {
      runtime.cachedFastDdc = { key: opts.stateKey, value: res, at: Date.now() };
    }
    return res;
  };

  const readDisplaysState = async (): Promise<ConnectedDisplay[]> => {
    const skipProbe = isLocalDdcSilentFast(config);
    const dispKey = skipProbe ? "noprobeddc" : "probe";
    if (
      !opts.full &&
      !opts.forceFreshDdc &&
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
    if (!opts.full) runtime.cachedDisplays = { key: dispKey, value: list, at: Date.now() };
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

  const skippedLocal = Boolean((ddcR.value as Record<string, unknown>).skippedLocal);
  delete (ddcR.value as Record<string, unknown>).skippedLocal;
  const requestedSvc = opts.svc ? Number.parseInt(opts.svc, 10) : null;
  let displays = dispsR.value;
  const selectedDisp =
    (requestedSvc !== null
      ? displays.find((d) => d.serviceIndex === requestedSvc || d.index === requestedSvc)
      : displays.find((d) => d.isMain && !d.builtin) ?? displays.find((d) => !d.builtin) ?? displays[0]) ??
    null;

  let display = applySelectedDisplay(dispR.value, selectedDisp, requestedSvc, Boolean(deps.displayInspector));
  syncDisplaySignature(display);

  const pbpKey = config.split.pbpOnVcp?.trim().toUpperCase().replace(/^0X/, "0x");
  const resolved = await resolveDdcWithPeerFallback(ctx, {
    config,
    ddcArgs,
    status: ddcR.value as unknown as DdcStatusResponse,
    skippedLocal,
    peerHealth: peerR.value,
    requestedSvc,
    full: opts.full,
    forceFreshDdc: opts.forceFreshDdc,
    stateKey: opts.stateKey,
    pbpKey,
  });
  const status = resolved.status;
  ddcR.ms += resolved.extraDdcMs;

  const primaryExtId =
    (requestedSvc === 0
      ? displays.find((d) => !d.builtin && (d.serviceIndex === 0 || d.index === 0))?.id
      : null) ??
    selectedDisp?.id ??
    displays.find((d) => !d.builtin && d.isMain)?.id ??
    displays.find((d) => !d.builtin)?.id ??
    null;
  if (status.ok && status.via === "windows-relay" && (requestedSvc === null || requestedSvc === 0) && primaryExtId) {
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
  if (!display.pbpDetected && computePbpDetected(display, matchedProfile.profile)) {
    display = { ...display, pbpDetected: true };
  }

  const activeMode = resolveActiveMode(ctx, config, status, display, usbR.value, pbpKey);
  const resolvedServiceIndex =
    requestedSvc !== null
      ? requestedSvc
      : selectedDisp?.serviceIndex ?? (typeof status.serviceIndex === "number" ? status.serviceIndex : null);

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
    urls: { publicHost: config.publicHost, ...getNetworkUrls(port) },
    activeMode,
    syncState: runtime.activeSyncState,
    matchedProfile,
    peerHealth: peerR.value,
    display,
    displays,
    selectedServiceIndex: resolvedServiceIndex,
    usbHub: usbR.value,
    kvm: { ...kvmR.value, provider: kvmR.value.provider ?? config.modules.kvmProvider },
    audio: { ...audioR.value, provider: audioR.value.provider ?? config.modules.audioProvider },
    ddc: status,
    timings,
    config: redactConfig(config),
  };
}

export async function handleStateQuery(
  ctx: AppContext,
  query: Record<string, string | undefined>
) {
  const full = query.full === "1";
  const forceFreshDdc = query.fresh === "1";
  const svc = typeof query.service === "string" && /^\d+$/.test(query.service) ? query.service : "";
  const stateKey = `${full ? "full" : "fast"}:${svc}`;
  const existing = ctx.runtime.inflightState.get(stateKey);
  if (existing) return existing;

  const task = computeStateSnapshot(ctx, { full, forceFreshDdc, svc, stateKey });
  ctx.runtime.inflightState.set(stateKey, task as Promise<Record<string, unknown>>);
  try {
    return await task;
  } finally {
    ctx.runtime.inflightState.delete(stateKey);
  }
}
