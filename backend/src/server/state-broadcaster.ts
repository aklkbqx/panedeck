import type { RealtimeHub } from "./realtime-hub";

function normalizeVcpKey(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.toUpperCase().replace(/^0X/, "0x");
}

function normalizePeripheralsIdentity(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => String(item)).sort();
}

function normalizeHostsStatusFingerprint(raw: unknown): Array<unknown> {
  if (!raw || typeof raw !== "object") return [];
  const entries = raw as Record<string, Record<string, unknown> | undefined>;
  return Object.keys(entries)
    .sort()
    .map((id) => {
      const st = entries[id];
      if (!st || typeof st !== "object") return [id, null];
      const detectedDisplay = st.detectedDisplay as Record<string, unknown> | undefined;
      return [
        id,
        st.powerState ?? null,
        st.wakeStage ?? null,
        Boolean(st.networkReachable),
        Boolean(st.agentReachable),
        Boolean(st.remoteReady),
        Boolean(st.touchpadReady),
        st.remoteProvider ?? null,
        st.lockScreenActive ?? null,
        st.wakeError ?? null,
        detectedDisplay
          ? [detectedDisplay.width ?? null, detectedDisplay.height ?? null, detectedDisplay.aspectRatio ?? null]
          : null,
        Array.isArray(st.openRemotePorts)
          ? [...st.openRemotePorts].map(Number).filter(Number.isFinite).sort((a, b) => a - b)
          : [],
        Array.isArray(st.capabilities) ? [...st.capabilities].map(String).sort() : [],
      ];
    });
}

function normalizeDisplaysFingerprint(raw: unknown): Array<unknown> {
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => {
    if (!item || typeof item !== "object") return null;
    const d = item as Record<string, unknown>;
    return [
      d.id ?? null,
      d.index ?? null,
      d.serviceIndex ?? null,
      d.name ?? null,
      d.pixelWidth ?? null,
      d.pixelHeight ?? null,
      d.refreshHz ?? null,
      Boolean(d.builtin),
      Boolean(d.isMain),
      Boolean(d.asleep),
      Boolean(d.mirrored),
      Boolean(d.edidMissing),
      d.ddcProbed ?? null,
      d.ddcSupported ?? null,
      d.transport ?? null,
    ];
  });
}

function redactConfigForFingerprint(cfg: Record<string, unknown>): Record<string, unknown> {
  const peer = (cfg.peerRelay ?? null) as Record<string, unknown> | null;
  const primary = (cfg.primaryRelay ?? null) as Record<string, unknown> | null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(cfg)) {
    if (k === "peerRelay" && peer && typeof peer === "object") {
      out.peerRelay = {
        enabled: Boolean(peer.enabled),
        windowsUrl: peer.windowsUrl ?? "",
        hasToken: Boolean(peer.hasToken || (typeof peer.token === "string" && peer.token.trim().length > 0)),
      };
    } else if (k === "primaryRelay" && primary && typeof primary === "object") {
      out.primaryRelay = {
        enabled: Boolean(primary.enabled),
        url: primary.url ?? "",
        hasToken: Boolean(primary.hasToken || (typeof primary.token === "string" && primary.token.trim().length > 0)),
      };
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function computeStateFingerprint(state: Record<string, unknown>): string {
  const disp = (state.display ?? {}) as Record<string, unknown>;
  const usb = (state.usbHub ?? {}) as Record<string, unknown>;
  const kvm = (state.kvm ?? {}) as Record<string, unknown>;
  const audio = (state.audio ?? {}) as Record<string, unknown>;
  const peer = (state.peerHealth ?? {}) as Record<string, unknown>;
  const primary = (state.primaryHealth ?? {}) as Record<string, unknown>;
  const ddc = (state.ddc ?? {}) as Record<string, unknown>;
  const vals = (ddc.values ?? {}) as Record<string, { current?: number }>;
  const cfg = (state.config ?? {}) as Record<string, unknown>;
  const split = (cfg.split ?? {}) as Record<string, unknown>;
  const sync = (state.syncState ?? null) as Record<string, unknown> | null;
  const syncTargets = (sync?.targets ?? null) as Record<string, unknown> | null;

  const rawPbpVcp = typeof split.pbpOnVcp === "string" ? split.pbpOnVcp.trim() : "";
  const pbpVcpKey = normalizeVcpKey(rawPbpVcp);
  const customPbpValue = pbpVcpKey
    ? (vals[pbpVcpKey]?.current ?? vals[rawPbpVcp]?.current ?? null)
    : null;

  return JSON.stringify({
    mode: state.activeMode ?? null,
    sync: sync
      ? [
          Boolean(sync.active),
          sync.syncId ?? null,
          sync.mode ?? null,
          sync.phase ?? null,
          Boolean(syncTargets?.usb),
          Boolean(syncTargets?.kvm),
          Boolean(syncTargets?.audio),
        ]
      : null,
    disp: [
      disp.name ?? null,
      Boolean(disp.asleep),
      Boolean(disp.edidMissing),
      Boolean(disp.pbpDetected),
      disp.pixelWidth ?? null,
      disp.pixelHeight ?? null,
      disp.refreshHz ?? null,
      Boolean(disp.mirrored),
      Boolean(disp.ghostExtendedRisk),
      disp.physicalCount ?? null,
    ],
    displays: normalizeDisplaysFingerprint(state.displays),
    selectedServiceIndex: state.selectedServiceIndex ?? null,
    matchedProfileId:
      ((state.matchedProfile as { profile?: { id?: unknown } } | undefined)?.profile?.id) ?? null,
    usb: [
      Boolean(usb.hubAttachedToMac),
      Boolean(usb.webcamDetected),
      Boolean(usb.monitorLanDetected),
      normalizePeripheralsIdentity(usb.peripherals),
    ],
    kvm: [
      Boolean(kvm.deskflowInstalled),
      kvm.serverRunning,
      Boolean(kvm.portListening),
      Boolean(kvm.windowsReachable),
      kvm.windowsClientConnected,
      kvm.layout,
      kvm.provider ?? null,
      Boolean(kvm.manualOverride),
      kvm.watcherState ?? null,
    ],
    audio: [
      Boolean(audio.installed),
      Boolean(audio.aooServerRunning),
      Boolean(audio.macReceiverRunning),
      Boolean(audio.windowsReachable),
      Boolean(audio.windowsPeerConnected),
      audio.active,
      audio.state,
      audio.direction,
      audio.outputDevice,
      audio.macDefaultOutput ?? null,
      Boolean(audio.outputDeviceOnMac),
      audio.provider ?? null,
      Boolean(audio.manualOverride),
    ],
    peer: [
      Boolean(peer.configured),
      Boolean(peer.reachable),
      peer.url ?? null,
      Array.isArray(peer.capabilities) ? [...peer.capabilities].map(String).sort() : [],
    ],
    primary: [
      primary.configured ?? null,
      primary.reachable ?? null,
      primary.url ?? null,
      Array.isArray(primary.capabilities) ? [...primary.capabilities].map(String).sort() : [],
    ],
    ddc: [
      ddc.ok,
      ddc.responsive ?? null,
      ddc.via,
      ddc.gammaBrightness ?? null,
      vals["0x10"]?.current,
      vals["0x12"]?.current,
      vals["0x14"]?.current,
      vals["0x60"]?.current,
      vals["0x62"]?.current,
      vals["0x8D"]?.current,
      vals["0xA5"]?.current,
      vals["0xDC"]?.current,
    ],
    pbpVcp: [pbpVcpKey, customPbpValue],
    hosts: normalizeHostsStatusFingerprint(state.hostsStatus),
    layout: split.layout ?? null,
    profileId: cfg.profileId ?? null,
    config: redactConfigForFingerprint(cfg),
  });
}

export interface StateBroadcaster {
  start(): void;
  stop(): void;
  syncRunningState(): void;
  tick(force?: boolean): Promise<void>;
  pushNow(serviceIndex?: number | null): Promise<void>;
  schedulePush(delayMs?: number): void;
}

export function createStateBroadcaster(opts: {
  hub: RealtimeHub;
  fetchState: (serviceIndex: number | null) => Promise<Record<string, unknown> | null>;
  isBusy?: () => boolean;
  intervalMs?: number;
}): StateBroadcaster {
  const intervalMs = opts.intervalMs ?? 2500;
  let timer: ReturnType<typeof setInterval> | null = null;
  let pushTimer: ReturnType<typeof setTimeout> | null = null;
  let inFlightPromise: Promise<void> | null = null;
  let pendingAll = false;
  let pendingForce = false;
  const pendingTargetedServices = new Set<number | null>();
  let pendingWaiters: Array<() => void> = [];
  let cycleGen = 0;
  const lastFingerprints = new Map<string, string>();

  const canonicalizeSvc = (svc: number | null): number | null =>
    typeof svc === "number" && Number.isFinite(svc) && svc > 0 ? svc : null;

  const keyFor = (svc: number | null) => {
    const c = canonicalizeSvc(svc);
    return c === null ? "primary" : `svc:${c}`;
  };

  const resolveWaiters = (waiters: Array<() => void>) => {
    for (const resolve of waiters) resolve();
  };

  const enqueueWaiter = (): Promise<void> =>
    new Promise((resolve) => {
      pendingWaiters.push(resolve);
    });

  const pruneFingerprints = (activeTargets: Array<number | null>) => {
    const activeKeys = new Set(activeTargets.map(keyFor));
    for (const k of lastFingerprints.keys()) {
      if (!activeKeys.has(k)) lastFingerprints.delete(k);
    }
  };

  const schedulePush = (delayMs = 200) => {
    if (opts.hub.wsClients.size === 0) return;
    if (pushTimer) clearTimeout(pushTimer);
    pushTimer = setTimeout(() => {
      pushTimer = null;
      void tick(false);
    }, delayMs);
  };

  const runCycle = async (
    initialAll: boolean,
    initialForce: boolean,
    initialTargeted: number | null | undefined,
    initialWaiters: Array<() => void>
  ): Promise<void> => {
    let doAll = initialAll;
    let doForce = initialForce;
    const targetedList = new Set<number | null>();
    if (initialTargeted !== undefined) targetedList.add(canonicalizeSvc(initialTargeted));
    let currentWaiters = initialWaiters;

    try {
      while (opts.hub.wsClients.size > 0) {
        const passGen = cycleGen;
        opts.hub.pruneStaleWs();
        if (opts.hub.wsClients.size === 0) {
          stop();
          return;
        }

        const fetchedThisPass = new Map<string, { svc: number | null; forceEmit: boolean }>();
        if (doAll) {
          const targets = opts.hub.activeServiceIndices();
          pruneFingerprints(targets);
          for (const svc of targets) {
            const c = canonicalizeSvc(svc);
            fetchedThisPass.set(keyFor(c), { svc: c, forceEmit: doForce });
          }
        }
        for (const tSvc of targetedList) {
          const c = canonicalizeSvc(tSvc);
          fetchedThisPass.set(keyFor(c), { svc: c, forceEmit: true });
        }

        for (const { svc, forceEmit } of fetchedThisPass.values()) {
          if (passGen !== cycleGen || opts.hub.wsClients.size === 0) break;
          let snapshot: Record<string, unknown> | null = null;
          try {
            snapshot = await opts.fetchState(svc);
          } catch {
            // Skip transient state fetch error so periodic broadcaster loop never crashes
            continue;
          }
          if (passGen !== cycleGen || opts.hub.wsClients.size === 0 || !snapshot) continue;
          const fp = computeStateFingerprint(snapshot);
          const k = keyFor(svc);
          if (forceEmit || lastFingerprints.get(k) !== fp) {
            lastFingerprints.set(k, fp);
            opts.hub.emit("state_snapshot", { state: snapshot }, { serviceIndex: svc });
          }
        }

        resolveWaiters(currentWaiters);
        currentWaiters = [];

        if (passGen !== cycleGen || opts.hub.wsClients.size === 0) break;
        if (!pendingAll && pendingTargetedServices.size === 0) break;

        if (!pendingForce && pendingTargetedServices.size === 0 && opts.isBusy?.()) {
          pendingAll = false;
          pendingForce = false;
          resolveWaiters(pendingWaiters.splice(0));
          schedulePush(100);
          break;
        }

        doAll = pendingAll;
        doForce = pendingForce;
        targetedList.clear();
        for (const t of pendingTargetedServices) targetedList.add(t);
        pendingAll = false;
        pendingForce = false;
        pendingTargetedServices.clear();
        currentWaiters = pendingWaiters.splice(0);
      }
    } finally {
      resolveWaiters(currentWaiters);
      inFlightPromise = null;
    }
  };

  const tick = async (force = false) => {
    if (opts.hub.wsClients.size === 0) return;
    if (inFlightPromise) {
      pendingAll = true;
      if (force) pendingForce = true;
      if (force) return enqueueWaiter();
      return;
    }
    if (!force && opts.isBusy?.()) {
      schedulePush(300);
      return;
    }
    inFlightPromise = runCycle(true, force, undefined, []);
    await inFlightPromise;
  };

  const pushNow = async (serviceIndex?: number | null) => {
    if (opts.hub.wsClients.size === 0) return;
    if (serviceIndex === undefined) {
      await tick(true);
      return;
    }
    const targetSvc = canonicalizeSvc(serviceIndex);
    if (inFlightPromise) {
      pendingTargetedServices.add(targetSvc);
      await enqueueWaiter();
      return;
    }
    inFlightPromise = runCycle(false, true, targetSvc, []);
    await inFlightPromise;
  };

  const start = () => {
    if (timer) return;
    timer = setInterval(() => {
      void tick(false);
    }, intervalMs);
  };

  const stop = () => {
    cycleGen++;
    pendingAll = false;
    pendingForce = false;
    pendingTargetedServices.clear();
    resolveWaiters(pendingWaiters.splice(0));
    if (pushTimer) {
      clearTimeout(pushTimer);
      pushTimer = null;
    }
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    lastFingerprints.clear();
  };

  const syncRunningState = () => {
    if (opts.hub.wsClients.size > 0) start();
    else stop();
  };

  return { start, stop, syncRunningState, tick, pushNow, schedulePush };
}
