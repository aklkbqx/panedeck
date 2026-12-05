import type {
  HostPowerAction,
  HostPowerState,
  HostRuntimeStatus,
  LogEntry,
  PublicMonitorConfig,
  RemoteProvider,
  RemoteSessionView,
} from "./api";

export interface DemoMockBridge {
  getConfig: () => PublicMonitorConfig;
  emitEvent: (type: string, payload: Record<string, unknown>) => void;
  appendLog: (
    level: LogEntry["level"],
    category: LogEntry["category"],
    action: string,
    ok: boolean,
    message: string
  ) => void;
  jsonResponse: (payload: unknown, status?: number) => Response;
}

export interface DemoHostsMockOptions {
  wakeStepDelaysMs?: readonly [number, number, number];
}

type WakeWaiter = (outcome: { cancelled: boolean }) => void;

const DEFAULT_WAKE_STEP_DELAYS_MS: readonly [number, number, number] = [650, 1300, 1850];

interface DemoHostsStore {
  bridge: DemoMockBridge;
  hostsStatus: Record<string, HostRuntimeStatus>;
  remoteSessions: RemoteSessionView[];
  wakeTimers: Map<string, ReturnType<typeof setTimeout>[]>;
  wakeWaiters: Map<string, Set<WakeWaiter>>;
  wakeStepDelaysMs: readonly [number, number, number];
}

function createDefaultHostStatus(
  hostId: string,
  role?: string,
  provider?: RemoteProvider
): HostRuntimeStatus {
  const isPrimary = role === "primary" || hostId === "primary";
  return {
    hostId,
    powerState: isPrimary ? "online" : "sleeping",
    wakeStage: "idle",
    networkReachable: isPrimary,
    agentReachable: isPrimary,
    remoteReady: isPrimary,
    remoteProvider: provider ?? (isPrimary ? "sunshine-webrtc" : "apollo-webrtc"),
    lockScreenActive: false,
    capabilities: isPrimary
      ? ["lock", "sleep", "reboot", "touchpad", "remote"]
      : ["wol", "lock", "sleep", "reboot", "shutdown", "touchpad", "remote"],
    detectedDisplay: isPrimary
      ? { width: 5120, height: 1440, aspectRatio: "32:9", refreshHz: 70 }
      : { width: 2560, height: 1440, aspectRatio: "16:9", refreshHz: 144 },
    latencyMs: isPrimary ? 1 : undefined,
    checkedAt: new Date().toISOString(),
  };
}

function syncHostsStatus(store: DemoHostsStore): Record<string, HostRuntimeStatus> {
  const hosts = store.bridge.getConfig().hosts ?? [];
  for (const h of hosts) {
    const existing = store.hostsStatus[h.id];
    const provider = h.remote?.provider ?? existing?.remoteProvider ?? "apollo-webrtc";
    const caps = h.powerCapabilities ?? existing?.capabilities ?? ["wol", "touchpad", "remote"];
    store.hostsStatus[h.id] = existing
      ? { ...existing, remoteProvider: provider, capabilities: caps }
      : { ...createDefaultHostStatus(h.id, h.role, provider), capabilities: caps };
  }
  return { ...store.hostsStatus };
}

function settleWakeWaiters(store: DemoHostsStore, hostId: string, cancelled: boolean): void {
  const waiters = store.wakeWaiters.get(hostId);
  if (!waiters || waiters.size === 0) return;
  store.wakeWaiters.delete(hostId);
  for (const resolve of waiters) resolve({ cancelled });
}

function addWakeWaiter(store: DemoHostsStore, hostId: string): Promise<{ cancelled: boolean }> {
  return new Promise((resolve) => {
    let waiters = store.wakeWaiters.get(hostId);
    if (!waiters) {
      waiters = new Set();
      store.wakeWaiters.set(hostId, waiters);
    }
    waiters.add(resolve);
  });
}

function clearWakeTimers(store: DemoHostsStore, hostId: string): void {
  const timers = store.wakeTimers.get(hostId);
  if (timers) {
    for (const timer of timers) clearTimeout(timer);
    store.wakeTimers.delete(hostId);
  }
  settleWakeWaiters(store, hostId, true);
}

function scheduleWakeSequence(store: DemoHostsStore, hostId: string): string {
  clearWakeTimers(store, hostId);
  const wakeId = `wake-${hostId}-${Date.now()}`;
  const current = store.hostsStatus[hostId] ?? createDefaultHostStatus(hostId);
  const startedAt = Date.now();

  store.hostsStatus[hostId] = {
    ...current,
    powerState: "waking",
    wakeStage: "sending_magic",
    wakeId,
    wakeAttempt: 1,
    wakeMaxAttempts: 1,
    wakeElapsedMs: 120,
    wakeVia: "direct",
    checkedAt: new Date().toISOString(),
  };
  store.bridge.emitEvent("host_wake_progress", {
    hostId,
    wakeId,
    stage: "sending_magic",
    elapsedMs: 120,
    attempt: 1,
    maxAttempts: 1,
    via: "direct",
  });
  store.bridge.emitEvent("host_status_changed", { hostId, status: store.hostsStatus[hostId] });

  const [probeDelayMs, agentDelayMs, remoteDelayMs] = store.wakeStepDelaysMs;
  const steps: Array<{
    delayMs: number;
    stage: HostRuntimeStatus["wakeStage"];
    patch: Partial<HostRuntimeStatus>;
    finalOnline?: boolean;
  }> = [
    { delayMs: probeDelayMs, stage: "probing_network", patch: { networkReachable: true } },
    { delayMs: agentDelayMs, stage: "agent_ready", patch: { networkReachable: true, agentReachable: true } },
    {
      delayMs: remoteDelayMs,
      stage: "remote_ready",
      patch: { networkReachable: true, agentReachable: true, remoteReady: true, latencyMs: 2 },
      finalOnline: true,
    },
  ];

  const timers = steps.map((step) =>
    setTimeout(() => {
      const elapsedMs = Date.now() - startedAt;
      const prev = store.hostsStatus[hostId] ?? createDefaultHostStatus(hostId);
      const nextState: HostPowerState = step.finalOnline ? "online" : "waking";
      store.hostsStatus[hostId] = {
        ...prev,
        ...step.patch,
        powerState: nextState,
        wakeStage: step.stage,
        wakeId,
        wakeElapsedMs: elapsedMs,
        checkedAt: new Date().toISOString(),
      };
      store.bridge.emitEvent("host_wake_progress", {
        hostId,
        wakeId,
        stage: step.stage,
        elapsedMs,
        attempt: 1,
        maxAttempts: 1,
        via: "direct",
      });
      if (step.finalOnline) {
        store.bridge.emitEvent("host_status_changed", { hostId, status: store.hostsStatus[hostId] });
        store.wakeTimers.delete(hostId);
        settleWakeWaiters(store, hostId, false);
      }
    }, step.delayMs)
  );
  store.wakeTimers.set(hostId, timers);
  return wakeId;
}

function handleHostPower(store: DemoHostsStore, hostId: string, action: HostPowerAction): Response {
  const prev = store.hostsStatus[hostId] ?? createDefaultHostStatus(hostId);
  clearWakeTimers(store, hostId);
  if (action === "lock") {
    store.hostsStatus[hostId] = { ...prev, lockScreenActive: true, checkedAt: new Date().toISOString() };
  } else if (action === "sleep" || action === "shutdown") {
    store.hostsStatus[hostId] = {
      ...prev,
      powerState: action === "sleep" ? "sleeping" : "offline",
      wakeStage: "idle",
      networkReachable: false,
      agentReachable: false,
      remoteReady: false,
      checkedAt: new Date().toISOString(),
    };
    store.remoteSessions = store.remoteSessions.filter((s) => s.hostId !== hostId);
    store.bridge.emitEvent("remote_sessions_changed", { sessions: store.remoteSessions });
  } else if (action === "reboot") {
    store.hostsStatus[hostId] = {
      ...prev,
      powerState: "waking",
      wakeStage: "probing_network",
      agentReachable: false,
      remoteReady: false,
      checkedAt: new Date().toISOString(),
    };
    const timer = setTimeout(() => {
      const latest = store.hostsStatus[hostId] ?? createDefaultHostStatus(hostId);
      store.hostsStatus[hostId] = {
        ...latest,
        powerState: "online",
        wakeStage: "remote_ready",
        networkReachable: true,
        agentReachable: true,
        remoteReady: true,
        lockScreenActive: true,
        checkedAt: new Date().toISOString(),
      };
      store.bridge.emitEvent("host_status_changed", { hostId, status: store.hostsStatus[hostId] });
    }, 1500);
    store.wakeTimers.set(hostId, [timer]);
  }
  store.bridge.emitEvent("host_status_changed", { hostId, status: store.hostsStatus[hostId] });
  store.bridge.appendLog("info", "kvm", `host.${action}`, true, `Simulated host ${action} on ${hostId}`);
  return store.bridge.jsonResponse({ ok: true, hostId, action });
}

function handleHostRequest(
  store: DemoHostsStore,
  method: string,
  path: string,
  body: Record<string, unknown>
): Promise<Response> | Response | null {
  if (method === "GET" && path === "/api/hosts/status") {
    return store.bridge.jsonResponse({ ok: true, hostsStatus: syncHostsStatus(store) });
  }
  if (method === "POST" && path === "/api/hosts/detect-mac") {
    return store.bridge.jsonResponse({
      ok: true,
      mac: "AA:BB:CC:DD:EE:02",
      broadcastIp: "192.168.1.255",
      source: "arp",
    });
  }
  const wakeMatch = path.match(/^\/api\/hosts\/([^/]+)\/wake$/);
  if (wakeMatch) {
    const hostId = decodeURIComponent(wakeMatch[1]!);
    if (method === "POST") {
      const existing = store.hostsStatus[hostId] ?? createDefaultHostStatus(hostId);
      if (existing.powerState === "online") {
        return store.bridge.jsonResponse({
          ok: true,
          alreadyOnline: true,
          via: "direct",
          status: existing,
        });
      }
      // Schedule first so any prior in-flight wake's waiters settle as cancelled before registering this waiter.
      const wakeId = scheduleWakeSequence(store, hostId);
      const wait = body.wait !== false;
      store.bridge.appendLog("info", "kvm", "host.wake", true, `Simulated Wake-on-LAN sequence for ${hostId}`);
      if (!wait) {
        return store.bridge.jsonResponse(
          { ok: true, wakeId, via: "direct", status: store.hostsStatus[hostId] },
          202
        );
      }
      return addWakeWaiter(store, hostId).then(({ cancelled }) => {
        const status = store.hostsStatus[hostId];
        if (cancelled) {
          return store.bridge.jsonResponse({ ok: false, wakeId, via: "direct", error: "cancelled", status });
        }
        return store.bridge.jsonResponse({ ok: true, wakeId, via: "direct", status });
      });
    }
    if (method === "DELETE") {
      clearWakeTimers(store, hostId);
      const prev = store.hostsStatus[hostId] ?? createDefaultHostStatus(hostId);
      store.hostsStatus[hostId] = { ...prev, powerState: "sleeping", wakeStage: "idle", checkedAt: new Date().toISOString() };
      store.bridge.emitEvent("host_status_changed", { hostId, status: store.hostsStatus[hostId] });
      return store.bridge.jsonResponse({ ok: true });
    }
  }
  const powerMatch = path.match(/^\/api\/hosts\/([^/]+)\/power$/);
  if (powerMatch && method === "POST") {
    const hostId = decodeURIComponent(powerMatch[1]!);
    const action = (typeof body.action === "string" ? body.action : "lock") as HostPowerAction;
    return handleHostPower(store, hostId, action);
  }
  return null;
}

function createRemoteSession(store: DemoHostsStore, body: Record<string, unknown>): Response {
  const hostId = typeof body.hostId === "string" ? body.hostId : "primary";
  const hostNode = store.bridge.getConfig().hosts?.find((h) => h.id === hostId);
  const provider: RemoteProvider =
    (typeof body.provider === "string" ? (body.provider as RemoteProvider) : undefined) ??
    hostNode?.remote?.provider ??
    "apollo-webrtc";
  const status = store.hostsStatus[hostId] ?? createDefaultHostStatus(hostId, hostNode?.role, provider);
  if (status.powerState !== "online" && provider !== "touchpad-only" && body.touchpadOnly !== true) {
    return store.bridge.jsonResponse({ ok: false, error: "host_offline", code: "HOST_OFFLINE" }, 409);
  }
  const sessionId = `demo-rem-${Date.now()}`;
  const now = new Date().toISOString();
  const session: RemoteSessionView = {
    id: sessionId,
    hostId,
    hostLabel: hostNode?.label ?? hostId,
    provider: body.touchpadOnly ? "touchpad-only" : provider,
    transport: body.touchpadOnly ? "touchpad" : "demo",
    state: "active",
    startedAt: now,
    lastActivityAt: now,
    clientIp: "127.0.0.1",
    current: true,
  };
  store.remoteSessions = [session, ...store.remoteSessions.filter((s) => s.id !== sessionId)];
  store.bridge.emitEvent("remote_sessions_changed", { sessions: store.remoteSessions });
  store.bridge.appendLog("info", "kvm", "remote.connect", true, `Started demo remote stream for ${session.hostLabel}`);
  return store.bridge.jsonResponse({
    ok: true,
    sessionId,
    hostId,
    hostLabel: session.hostLabel,
    provider: session.provider,
    ticket: `demo-ticket-${sessionId}`,
    ticketExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    iceServers: [],
    capabilities: {
      virtualDisplay: true,
      audio: true,
      clipboard: true,
      multiTouch: true,
      sasCtrlAltDel: true,
      wssFallback: false,
    },
    idleTimeoutSec: 900,
    hardCapSec: 14_400,
  });
}

function handleRemoteRequest(
  store: DemoHostsStore,
  method: string,
  path: string,
  body: Record<string, unknown>
): Response | null {
  if (method === "GET" && path === "/api/remote/sessions") {
    return store.bridge.jsonResponse({
      ok: true,
      maxSessions: 2,
      gatewayConfigured: true,
      sessions: store.remoteSessions,
    });
  }
  if (method === "POST" && path === "/api/remote/sessions/kill-all") {
    const killed = store.remoteSessions.length;
    store.remoteSessions = [];
    store.bridge.emitEvent("remote_sessions_changed", { sessions: store.remoteSessions });
    store.bridge.appendLog("warn", "system", "remote.killAll", true, `Terminated ${killed} demo remote session(s)`);
    return store.bridge.jsonResponse({ ok: true, killed, ticketsCleared: 0 });
  }
  const resumeMatch = path.match(/^\/api\/remote\/sessions\/([^/]+)\/resume$/);
  if (resumeMatch && method === "POST") {
    const sessionId = decodeURIComponent(resumeMatch[1]!);
    return store.bridge.jsonResponse({
      ok: true,
      sessionId,
      ticket: `demo-resume-${sessionId}`,
      ticketExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      iceServers: [],
    });
  }
  const sessionMatch = path.match(/^\/api\/remote\/sessions\/([^/]+)$/);
  if (sessionMatch && method === "DELETE") {
    const sessionId = decodeURIComponent(sessionMatch[1]!);
    store.remoteSessions = store.remoteSessions.filter((s) => s.id !== sessionId);
    store.bridge.emitEvent("remote_sessions_changed", { sessions: store.remoteSessions });
    return store.bridge.jsonResponse({ ok: true });
  }
  if (method === "POST" && path === "/api/remote/sessions") {
    return createRemoteSession(store, body);
  }
  return null;
}

/** Creates stateful in-browser demo mocks for multi-host power, WoL, and remote sessions. */
export function createDemoHostsMock(bridge: DemoMockBridge, options?: DemoHostsMockOptions) {
  const store: DemoHostsStore = {
    bridge,
    remoteSessions: [],
    wakeTimers: new Map(),
    wakeWaiters: new Map(),
    wakeStepDelaysMs: options?.wakeStepDelaysMs ?? DEFAULT_WAKE_STEP_DELAYS_MS,
    hostsStatus: {
      primary: createDefaultHostStatus("primary", "primary", "sunshine-webrtc"),
      peer: createDefaultHostStatus("peer", "peer", "apollo-webrtc"),
    },
  };
  return {
    getHostsStatus: () => syncHostsStatus(store),
    isHostOnline: (hostId: string) => store.hostsStatus[hostId]?.powerState === "online",
    scheduleWakeSequence: (hostId: string) => scheduleWakeSequence(store, hostId),
    handleHostRequest: (method: string, path: string, body: Record<string, unknown>) =>
      handleHostRequest(store, method, path, body),
    handleRemoteRequest: (method: string, path: string, body: Record<string, unknown>) =>
      handleRemoteRequest(store, method, path, body),
  };
}
