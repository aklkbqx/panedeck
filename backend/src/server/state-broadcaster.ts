import type { RealtimeHub } from "./realtime-hub";

export function computeStateFingerprint(state: Record<string, unknown>): string {
  const disp = (state.display ?? {}) as Record<string, unknown>;
  const usb = (state.usbHub ?? {}) as Record<string, unknown>;
  const kvm = (state.kvm ?? {}) as Record<string, unknown>;
  const audio = (state.audio ?? {}) as Record<string, unknown>;
  const peer = (state.peerHealth ?? {}) as Record<string, unknown>;
  const ddc = (state.ddc ?? {}) as Record<string, unknown>;
  const vals = (ddc.values ?? {}) as Record<string, { current?: number }>;
  const cfg = (state.config ?? {}) as Record<string, unknown>;
  const split = (cfg.split ?? {}) as Record<string, unknown>;

  return JSON.stringify({
    mode: state.activeMode ?? null,
    sync: state.syncState ?? null,
    disp: [disp.name, disp.asleep, disp.pbpDetected, disp.pixelWidth, disp.pixelHeight, disp.mirrored],
    usb: [usb.hubAttachedToMac, Array.isArray(usb.peripherals) ? usb.peripherals.length : 0],
    kvm: [kvm.serverRunning, kvm.windowsClientConnected, kvm.layout],
    audio: [audio.active, audio.state, audio.direction, audio.outputDevice],
    peer: [peer.reachable],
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
    layout: split.layout ?? null,
    profileId: cfg.profileId ?? null,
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
  const lastFingerprints = new Map<string, string>();

  const keyFor = (svc: number | null) => (svc === null ? "primary" : `svc:${svc}`);

  const tick = async (force = false) => {
    if (inFlight || opts.hub.wsClients.size === 0) return;
    if (!force && opts.isBusy?.()) return;
    opts.hub.pruneStaleWs();
    if (opts.hub.wsClients.size === 0) {
      stop();
      return;
    }
    inFlight = true;
    try {
      const targets = opts.hub.activeServiceIndices();
      for (const svc of targets) {
        const snapshot = await opts.fetchState(svc);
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
    }
  };

  const pushNow = async (serviceIndex?: number | null) => {
    if (opts.hub.wsClients.size === 0) return;
    if (serviceIndex !== undefined) {
      const snapshot = await opts.fetchState(serviceIndex);
      if (!snapshot) return;
      lastFingerprints.set(keyFor(serviceIndex), computeStateFingerprint(snapshot));
      opts.hub.emit("state_snapshot", { state: snapshot }, { serviceIndex });
      return;
    }
    await tick(true);
  };

  const schedulePush = (delayMs = 200) => {
    if (opts.hub.wsClients.size === 0) return;
    if (pushTimer) clearTimeout(pushTimer);
    pushTimer = setTimeout(() => {
      pushTimer = null;
      void tick(false);
    }, delayMs);
  };

  const start = () => {
    if (timer) return;
    timer = setInterval(() => {
      void tick(false);
    }, intervalMs);
  };

  const stop = () => {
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
