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
      return [
        id,
        st.powerState ?? null,
        st.wakeStage ?? null,
        Boolean(st.agentReachable),
        Boolean(st.remoteReady),
        Boolean(st.touchpadReady),
        st.lockScreenActive ?? null,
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
      Boolean(disp.mirrored),
      disp.physicalCount ?? null,
    ],
    usb: [
      Boolean(usb.hubAttachedToMac),
      Boolean(usb.webcamDetected),
      Boolean(usb.monitorLanDetected),
      normalizePeripheralsIdentity(usb.peripherals),
    ],
    kvm: [kvm.serverRunning, kvm.windowsClientConnected, kvm.layout],
    audio: [
      audio.active,
      audio.state,
      audio.direction,
      audio.outputDevice,
      Boolean(audio.installed),
      audio.macDefaultOutput ?? null,
      Boolean(audio.outputDeviceOnMac),
    ],
    peer: [peer.reachable],
    primary: [primary.configured ?? null, primary.reachable ?? null],
    ddc: [
      ddc.ok,
      ddc.via,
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
  let inFlight = false;
  let pendingPush = false;
  let pendingForce = false;
  const lastFingerprints = new Map<string, string>();

  const keyFor = (svc: number | null) => (svc === null ? "primary" : `svc:${svc}`);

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

  const tick = async (force = false) => {
    if (opts.hub.wsClients.size === 0) return;
    if (inFlight) {
      pendingPush = true;
      if (force) pendingForce = true;
      return;
    }
    if (!force && opts.isBusy?.()) {
      schedulePush(300);
      return;
    }
    opts.hub.pruneStaleWs();
    if (opts.hub.wsClients.size === 0) {
      stop();
      return;
    }
    inFlight = true;
    try {
      const targets = opts.hub.activeServiceIndices();
      pruneFingerprints(targets);
      for (const svc of targets) {
        let snapshot: Record<string, unknown> | null = null;
        try {
          snapshot = await opts.fetchState(svc);
        } catch {
          // Skip transient state fetch error so periodic broadcaster loop never crashes
          continue;
        }
        if (!snapshot) continue;
        const fp = computeStateFingerprint(snapshot);
        const k = keyFor(svc);
        if (force || lastFingerprints.get(k) !== fp) {
          lastFingerprints.set(k, fp);
          opts.hub.emit("state_snapshot", { state: snapshot }, { serviceIndex: svc });
        }
      }
    } finally {
      inFlight = false;
      if (pendingPush && opts.hub.wsClients.size > 0) {
        const nextForce = pendingForce;
        pendingPush = false;
        pendingForce = false;
        if (nextForce) {
          void tick(true);
        } else {
          schedulePush(100);
        }
      } else {
        pendingPush = false;
        pendingForce = false;
      }
    }
  };

  const pushNow = async (serviceIndex?: number | null) => {
    if (opts.hub.wsClients.size === 0) return;
    if (serviceIndex !== undefined) {
      let snapshot: Record<string, unknown> | null = null;
      try {
        snapshot = await opts.fetchState(serviceIndex);
      } catch {
        // Skip transient snapshot fetch error on explicit pushNow
        return;
      }
      if (!snapshot) return;
      lastFingerprints.set(keyFor(serviceIndex), computeStateFingerprint(snapshot));
      opts.hub.emit("state_snapshot", { state: snapshot }, { serviceIndex });
      return;
    }
    await tick(true);
  };

  const start = () => {
    if (timer) return;
    timer = setInterval(() => {
      void tick(false);
    }, intervalMs);
  };

  const stop = () => {
    pendingPush = false;
    pendingForce = false;
    if (pushTimer) {
      clearTimeout(pushTimer);
      pushTimer = null;
    }
    if (!timer) return;
    clearInterval(timer);
    timer = null;
    lastFingerprints.clear();
  };

  const syncRunningState = () => {
    if (opts.hub.wsClients.size > 0) start();
    else stop();
  };

  return { start, stop, syncRunningState, tick, pushNow, schedulePush };
}
