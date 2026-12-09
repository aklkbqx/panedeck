import { safeStringEqual } from "../auth-net";
import type { HostNode, MonitorConfig, RemoteProvider } from "../config";
import { createDefaultRemoteProviders, resolveLoopbackGatewayEndpoint } from "./providers";
import {
  attachProviderToSession,
  buildNewSessionRecord,
  checkSessionResumeEligibility,
  discardPendingProviderFrames,
  resolveEffectiveRemote,
  routeAuthenticatedSignalToProvider,
} from "./session-lifecycle";
import {
  createSessionRevocationOps,
  shouldDimPhysicalMonitor,
} from "./session-revocation";
import {
  createRemoteTicketStore,
  createSlidingRateLimiter,
  fallbackRemoteCapabilities,
  mintCoturnIceServers,
  resolveMaxRemoteSessions,
  resolveRemoteIdleTimeoutMs,
  safeCloseSignalSocket,
  toRemoteSessionView,
} from "./ticket-store";
import {
  MAX_RESUMES_PER_SESSION,
  REMOTE_BACKGROUND_PAUSE_CAP_MS,
  REMOTE_HANDOVER_GRACE_MS,
  REMOTE_MIN_GRACE_MS,
  REMOTE_RATE_LIMITS,
  REMOTE_SWEEP_INTERVAL_MS,
  WS_CLOSE_REMOTE_EXPIRED,
  WS_CLOSE_REMOTE_TAKEN_OVER,
  type ConsumeRemoteTicketResult,
  type CreateRemoteSessionInput,
  type CreateRemoteSessionResult,
  type IceServerConfig,
  type RemoteController,
  type RemoteControllerDeps,
  type RemoteProviderAdapter,
  type RemoteProviderHealth,
  type RemoteSessionRecord,
  type RemoteSessionView,
  type RemoteSignalSocketLike,
  type ResumeRemoteSessionResult,
} from "./types";

function isRecordClosed(rec: RemoteSessionRecord): boolean {
  return rec.state === "closed";
}

export function createRemoteController(deps: RemoteControllerDeps = {}): RemoteController {
  const nowMs = deps.nowMs ?? (() => Date.now());
  const maxSessions = resolveMaxRemoteSessions(deps.maxSessions);
  const idleTimeoutMs = resolveRemoteIdleTimeoutMs(deps.idleTimeoutMs);
  const providerList =
    deps.providers ??
    createDefaultRemoteProviders({
      gatewayUrl: deps.gatewayUrl,
      gatewayToken: deps.gatewayToken,
      fetchImpl: deps.fetchImpl,
    });

  const providerMap = new Map<RemoteProvider, RemoteProviderAdapter>();
  for (const adapter of providerList) {
    for (const p of adapter.providers) providerMap.set(p, adapter);
  }

  const sessions = new Map<string, RemoteSessionRecord>();
  const ticketStore = createRemoteTicketStore(nowMs);
  const idrRequested = new Set<string>();
  const dimmedHosts = new Set<string>();
  const dimmedSessionIds = new Set<string>();
  const sessionAttachChain = new Map<string, Promise<void>>();
  const latestAttachSocket = new Map<string, RemoteSignalSocketLike>();
  let bearerTokenGen = 1;
  let createSessionTail: Promise<void> = Promise.resolve();

  async function withCreateLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = createSessionTail;
    let release!: () => void;
    const next = new Promise<void>((res) => {
      release = res;
    });
    createSessionTail = prev.then(() => next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async function withSessionAttachLock<T>(
    remoteSessionId: string,
    fn: () => Promise<T>
  ): Promise<T> {
    const prev = sessionAttachChain.get(remoteSessionId);
    let release!: () => void;
    const next = new Promise<void>((res) => {
      release = res;
    });
    const chained = prev ? prev.then(() => next) : next;
    sessionAttachChain.set(remoteSessionId, chained);
    if (prev) await prev;
    try {
      return await fn();
    } finally {
      release();
      if (sessionAttachChain.get(remoteSessionId) === chained) {
        sessionAttachChain.delete(remoteSessionId);
        latestAttachSocket.delete(remoteSessionId);
      }
    }
  }

  const createIpLimiter = createSlidingRateLimiter(
    REMOTE_RATE_LIMITS.createIp.limit,
    REMOTE_RATE_LIMITS.createIp.windowMs,
    nowMs
  );
  const createSidLimiter = createSlidingRateLimiter(
    REMOTE_RATE_LIMITS.createSid.limit,
    REMOTE_RATE_LIMITS.createSid.windowMs,
    nowMs
  );
  const resumeSidLimiter = createSlidingRateLimiter(
    REMOTE_RATE_LIMITS.resumeSid.limit,
    REMOTE_RATE_LIMITS.resumeSid.windowMs,
    nowMs
  );
  const wsUpgradeIpLimiter = createSlidingRateLimiter(
    REMOTE_RATE_LIMITS.wsUpgradeIp.limit,
    REMOTE_RATE_LIMITS.wsUpgradeIp.windowMs,
    nowMs
  );
  const clipboardLimiter = createSlidingRateLimiter(
    REMOTE_RATE_LIMITS.clipboardSession.limit,
    REMOTE_RATE_LIMITS.clipboardSession.windowMs,
    nowMs
  );
  const iceRestartLimiter = createSlidingRateLimiter(
    REMOTE_RATE_LIMITS.iceRestartSession.limit,
    REMOTE_RATE_LIMITS.iceRestartSession.windowMs,
    nowMs
  );

  const mintIceServers = (sid: string, remoteSessionId: string): IceServerConfig[] =>
    mintCoturnIceServers({
      sid,
      remoteSessionId,
      nowMs: nowMs(),
      turnUrls: deps.turnUrls,
      turnSecret: deps.turnSecret,
    });

  const revocation = createSessionRevocationOps({
    sessions,
    ticketStore,
    providerMap,
    providerList,
    idrRequested,
    dimmedHosts,
    dimmedSessionIds,
    clipboardLimiter,
    iceRestartLimiter,
    nowMs,
    deps,
    bumpBearerTokenGen: () => {
      bearerTokenGen++;
    },
  });

  let sweepTimer: ReturnType<typeof setInterval> | null = null;
  if (deps.enableSweepTimer !== false) {
    sweepTimer = setInterval(() => void revocation.sweepExpired(), REMOTE_SWEEP_INTERVAL_MS);
    if (typeof (sweepTimer as { unref?: () => void }).unref === "function") {
      (sweepTimer as { unref: () => void }).unref();
    }
  }

  const preflightSession = (
    host: HostNode,
    config: MonitorConfig,
    touchpadOnly?: boolean
  ): { ok: true; provider: RemoteProvider } | { ok: false; status: 400 | 403 | 503; error: string } => {
    if (!config.modules.remote) {
      return { ok: false, status: 403, error: "remote_module_disabled" };
    }
    const { provider, remoteConfig } = resolveEffectiveRemote(host, config, touchpadOnly);
    if (provider === "none" || !remoteConfig.enabled) {
      return { ok: false, status: 400, error: "remote_disabled_for_host" };
    }
    const adapter = providerMap.get(provider);
    if (adapter?.preflight) {
      const check = adapter.preflight(host, config);
      if (!check.ok) return check;
    }
    return { ok: true, provider };
  };

  return {
    maxSessions,
    idleTimeoutMs,
    get gatewayConfigured() {
      return (
        resolveLoopbackGatewayEndpoint(deps.gatewayUrl) !== null ||
        (!deps.gatewayUrl &&
          resolveLoopbackGatewayEndpoint(process.env.PANEDECK_RDP_SIDECAR_URL) !== null)
      );
    },
    preflightSession,

    createSession(input: CreateRemoteSessionInput): Promise<CreateRemoteSessionResult> {
      return withCreateLock(async () => {
        await revocation.sweepExpired();
        const ipRl = createIpLimiter.consume(input.clientIp || "unknown");
        if (!ipRl.allowed) {
          return { ok: false, status: 429, error: "rate_limited", retryAfterSec: ipRl.retryAfterSec };
        }
        const sidRl = createSidLimiter.consume(input.viaBearer ? "bearer" : input.sid);
        if (!sidRl.allowed) {
          return { ok: false, status: 429, error: "rate_limited", retryAfterSec: sidRl.retryAfterSec };
        }
        const preflight = preflightSession(input.host, input.config, input.touchpadOnly);
        if (!preflight.ok) {
          return preflight;
        }

        const { provider, remoteConfig } = resolveEffectiveRemote(
          input.host,
          input.config,
          input.touchpadOnly
        );

        let takenOverSessionId: string | undefined;
        const existing = Array.from(sessions.values()).find(
          (s) => s.hostId === input.host.id && s.state !== "closed"
        );
        if (existing) {
          if (!input.takeover) {
            return {
              ok: false,
              status: 409,
              error: "host_session_active",
              activeSessionId: existing.remoteSessionId,
            };
          }
          takenOverSessionId = existing.remoteSessionId;
          await revocation.terminateSession(existing, "session_taken_over", WS_CLOSE_REMOTE_TAKEN_OVER);
        }
        if (sessions.size >= maxSessions) {
          return { ok: false, status: 429, error: "max_remote_sessions_reached" };
        }

        const rec = buildNewSessionRecord({
          input,
          provider,
          remoteConfig,
          now: nowMs(),
          idleTimeoutMs,
          bearerTokenGen,
        });
        sessions.set(rec.remoteSessionId, rec);

        const { ticket, expiresAtMs } = ticketStore.mint(rec, "connect");
        const iceServers = mintIceServers(input.sid, rec.remoteSessionId);
        const adapter = providerMap.get(provider);
        const capabilities = adapter
          ? adapter.capabilities(provider, remoteConfig)
          : fallbackRemoteCapabilities(provider);

        deps.onSessionsChanged?.(takenOverSessionId ? "takeover" : "created");
        return {
          ok: true,
          sessionId: rec.remoteSessionId,
          ticket,
          ticketExpiresAt: new Date(expiresAtMs).toISOString(),
          iceServers,
          provider,
          capabilities,
          idleTimeoutSec: Math.round(idleTimeoutMs / 1000),
          hardExpiresAt: new Date(rec.hardExpiresAtMs).toISOString(),
          ...(takenOverSessionId ? { takenOverSessionId } : {}),
        };
      });
    },

    async resumeSession(opts): Promise<ResumeRemoteSessionResult> {
      const rl = resumeSidLimiter.consume(opts.sid);
      if (!rl.allowed) {
        return { ok: false, status: 429, error: "rate_limited", retryAfterSec: rl.retryAfterSec };
      }
      const rec = sessions.get(opts.remoteSessionId);
      if (!rec || rec.state === "closed") {
        return { ok: false, status: 404, error: "remote_session_not_found" };
      }
      const ownerMatch = rec.viaBearer
        ? rec.sid === "bearer" &&
          safeStringEqual(rec.sid, opts.sid) &&
          (opts.viaBearer === undefined || opts.viaBearer === true)
        : !opts.viaBearer && safeStringEqual(rec.sid, opts.sid);
      if (!ownerMatch) {
        return { ok: false, status: 403, error: "session_owner_mismatch" };
      }
      if (rec.viaBearer && rec.bearerTokenGen !== bearerTokenGen) {
        return { ok: false, status: 403, error: "bearer_token_rotated" };
      }
      const now = nowMs();
      const eligibilityErr = checkSessionResumeEligibility(rec, now);
      if (eligibilityErr) {
        if (eligibilityErr.terminateReason && eligibilityErr.closeCode) {
          await revocation.terminateSession(
            rec,
            eligibilityErr.terminateReason,
            eligibilityErr.closeCode
          );
          deps.onSessionsChanged?.(eligibilityErr.terminateReason);
        }
        return { ok: false, status: eligibilityErr.status, error: eligibilityErr.error };
      }
      if (rec.resumeCount >= MAX_RESUMES_PER_SESSION) {
        return { ok: false, status: 429, error: "max_resumes_exceeded" };
      }

      rec.resumeCount++;
      rec.lastActivityAtMs = now;
      rec.idleWarningSent = false;
      rec.pausedAtMs = null;
      rec.graceUntilMs = now + REMOTE_HANDOVER_GRACE_MS;
      // Transition paused or disconnected sessions into grace_handover so they cannot zombie indefinitely
      if (rec.state === "paused" || !rec.signalSocket) {
        rec.state = "grace_handover";
      }

      await revocation.sweepExpired();
      if (isRecordClosed(rec) || !sessions.has(rec.remoteSessionId)) {
        return { ok: false, status: 410, error: "session_closed" };
      }
      const iceServers = mintIceServers(opts.sid, rec.remoteSessionId);
      const handleBeforeResume = rec.providerHandle;
      const resumeRes = await handleBeforeResume
        ?.resume(iceServers)
        .catch((err) => ({ ok: false, error: err instanceof Error ? err.message : "resume_failed" }));
      if (isRecordClosed(rec) || !sessions.has(rec.remoteSessionId)) {
        return { ok: false, status: 410, error: "session_closed" };
      }
      if (resumeRes && !resumeRes.ok) {
        if (handleBeforeResume && rec.providerHandle === handleBeforeResume) {
          rec.providerHandle = null;
        }
        if (resumeRes.error === "session_closed" || resumeRes.error === "gateway_session_closed") {
          await handleBeforeResume?.close("provider_session_closed").catch(() => undefined);
          await revocation.terminateSession(rec, "provider_session_closed", WS_CLOSE_REMOTE_EXPIRED);
          deps.onSessionsChanged?.("provider_session_closed");
          return { ok: false, status: 410, error: "session_closed" };
        }
        await handleBeforeResume?.close("resume_failed").catch(() => undefined);
      }
      const { ticket, expiresAtMs } = ticketStore.mint(rec, "resume");
      return {
        ok: true,
        sessionId: rec.remoteSessionId,
        ticket,
        ticketExpiresAt: new Date(expiresAtMs).toISOString(),
        iceServers,
      };
    },

    consumeTicket(rawTicket: string, sid: string): ConsumeRemoteTicketResult {
      const res = ticketStore.popAndVerify(rawTicket, sid);
      if (!res.ok) return res;
      const session = sessions.get(res.record.remoteSessionId);
      if (!session || session.state === "closed" || session.hostId !== res.record.hostId) {
        return { ok: false, error: "remote_session_not_found" };
      }
      if (session.viaBearer && session.bearerTokenGen !== bearerTokenGen) {
        return { ok: false, error: "bearer_token_rotated" };
      }
      if (nowMs() >= session.hardExpiresAtMs) {
        return { ok: false, error: "session_hard_expired" };
      }
      return { ok: true, session, purpose: res.record.purpose };
    },

    async attachSignalSocket(
      remoteSessionId: string,
      socket: RemoteSignalSocketLike,
      config: MonitorConfig,
      isSocketClosed?: () => boolean
    ) {
      if (isSocketClosed?.()) {
        return { ok: false as const, error: "socket_closed" };
      }
      latestAttachSocket.set(remoteSessionId, socket);
      return withSessionAttachLock(remoteSessionId, async () => {
        if (isSocketClosed?.()) {
          return { ok: false as const, error: "socket_closed" };
        }
        if (latestAttachSocket.get(remoteSessionId) !== socket) {
          return { ok: false as const, error: "signal_replaced" };
        }
        const rec = sessions.get(remoteSessionId);
        if (!rec || rec.state === "closed") {
          return { ok: false as const, error: "remote_session_not_found" };
        }
        if (rec.viaBearer && rec.bearerTokenGen !== bearerTokenGen) {
          return { ok: false as const, error: "bearer_token_rotated" };
        }
        if (rec.signalSocket && rec.signalSocket !== socket) {
          safeCloseSignalSocket(rec.signalSocket, WS_CLOSE_REMOTE_TAKEN_OVER, "signal_replaced");
        }
        rec.signalSocket = socket;
        rec.graceUntilMs = null;
        rec.pausedAtMs = null;
        rec.lastActivityAtMs = nowMs();
        rec.idleWarningSent = false;

        const attached = await attachProviderToSession({
          rec,
          socket,
          config,
          adapter: providerMap.get(rec.provider),
          iceServers: mintIceServers(rec.sid, rec.remoteSessionId),
          idrRequested,
          isSocketClosed: () => Boolean(isSocketClosed?.()),
          isSuperseded: () => latestAttachSocket.get(remoteSessionId) !== socket,
          onSessionsChanged: deps.onSessionsChanged,
          onProviderClosed: (reason) => {
            void revocation.killSession(
              rec.remoteSessionId,
              `provider_closed:${reason}`,
              WS_CLOSE_REMOTE_EXPIRED
            );
          },
        });
        if (!attached.ok) {
          if (attached.error === "signal_replaced") {
            if (rec.signalSocket === socket) rec.signalSocket = null;
            safeCloseSignalSocket(socket, WS_CLOSE_REMOTE_TAKEN_OVER, "signal_replaced");
            return { ok: false as const, error: "signal_replaced" };
          }
          if (!isRecordClosed(rec)) {
            await revocation.terminateSession(
              rec,
              attached.error === "socket_closed_during_attach"
                ? "socket_closed_during_attach"
                : `provider_open_failed:${attached.error}`,
              WS_CLOSE_REMOTE_EXPIRED
            );
            deps.onSessionsChanged?.(
              attached.error === "socket_closed_during_attach" ? "disconnected" : "provider_open_failed"
            );
          }
          return { ok: false as const, error: attached.error };
        }
        if (isRecordClosed(rec) || !sessions.has(remoteSessionId)) {
          discardPendingProviderFrames(remoteSessionId, socket);
          return { ok: false as const, error: "session_closed" };
        }
        if (latestAttachSocket.get(remoteSessionId) !== socket || rec.signalSocket !== socket) {
          safeCloseSignalSocket(socket, WS_CLOSE_REMOTE_TAKEN_OVER, "signal_replaced");
          return { ok: false as const, error: "signal_replaced" };
        }
        if (isSocketClosed?.()) {
          discardPendingProviderFrames(remoteSessionId, socket);
          if (rec.signalSocket === socket) {
            await revocation.terminateSession(rec, "socket_closed_during_attach", WS_CLOSE_REMOTE_EXPIRED);
            deps.onSessionsChanged?.("disconnected");
          }
          return { ok: false as const, error: "socket_closed_during_attach" };
        }

        rec.state = "active";
        if (
          (!providerMap.has(rec.provider) || rec.providerHandle !== null) &&
          shouldDimPhysicalMonitor(rec) &&
          !dimmedSessionIds.has(rec.remoteSessionId)
        ) {
          dimmedHosts.add(rec.hostId);
          try {
            const dimmed = await deps.onMonitorPowerSave?.({
              action: "dim",
              hostId: rec.hostId,
              remoteSessionId: rec.remoteSessionId,
              virtualDisplay: true,
            });
            if (dimmed === false) {
              const hasOtherDimmed = Array.from(sessions.values()).some(
                (s) =>
                  s.hostId === rec.hostId &&
                  s.remoteSessionId !== rec.remoteSessionId &&
                  dimmedSessionIds.has(s.remoteSessionId)
              );
              if (!hasOtherDimmed) dimmedHosts.delete(rec.hostId);
            } else {
              dimmedSessionIds.add(rec.remoteSessionId);
            }
          } catch {
            const hasOtherDimmed = Array.from(sessions.values()).some(
              (s) =>
                s.hostId === rec.hostId &&
                s.remoteSessionId !== rec.remoteSessionId &&
                dimmedSessionIds.has(s.remoteSessionId)
            );
            if (!hasOtherDimmed) dimmedHosts.delete(rec.hostId);
          }
          if (isSocketClosed?.() && rec.signalSocket === socket && !isRecordClosed(rec)) {
            discardPendingProviderFrames(remoteSessionId, socket);
            await revocation.terminateSession(rec, "socket_closed_during_dim", WS_CLOSE_REMOTE_EXPIRED);
            deps.onSessionsChanged?.("disconnected");
            return { ok: false as const, error: "socket_closed_during_attach" };
          }
        }
        deps.onSessionsChanged?.("connected");
        return { ok: true as const, session: rec };
      });
    },

    async handleSignalMessage(remoteSessionId: string, msg: Record<string, unknown>) {
      const rec = sessions.get(remoteSessionId);
      if (!rec || rec.state === "closed") return { ok: false, error: "remote_session_not_found" };
      return routeAuthenticatedSignalToProvider({
        rec,
        msg,
        now: nowMs(),
        mintIceServers,
        checkIceRestartRateLimit: (id) => iceRestartLimiter.consume(id),
        onSessionsChanged: deps.onSessionsChanged,
      });
    },

    async handleSignalBinary(remoteSessionId: string, data: Uint8Array) {
      const rec = sessions.get(remoteSessionId);
      if (!rec || rec.state === "closed") return { ok: false, error: "remote_session_not_found" };
      rec.lastActivityAtMs = nowMs();
      rec.idleWarningSent = false;
      if (!rec.providerHandle) return { ok: false, error: "provider_not_attached" };
      return rec.providerHandle.sendBinary(data);
    },

    async handleSignalDisconnect(remoteSessionId: string, socket: RemoteSignalSocketLike) {
      const rec = sessions.get(remoteSessionId);
      if (!rec || rec.state === "closed" || rec.signalSocket !== socket) return;
      rec.signalSocket = null;
      const now = nowMs();
      if (now >= rec.hardExpiresAtMs || rec.state === "pending_auth") {
        await revocation.terminateSession(rec, "signal_disconnected", WS_CLOSE_REMOTE_EXPIRED);
        deps.onSessionsChanged?.("disconnected");
        return;
      }
      if (rec.state === "paused" && rec.pausedAtMs !== null) {
        const remainingPause = Math.max(
          REMOTE_MIN_GRACE_MS,
          REMOTE_BACKGROUND_PAUSE_CAP_MS - (now - rec.pausedAtMs)
        );
        await rec.providerHandle?.enterGraceWindow(remainingPause).catch(() => undefined);
        deps.onSessionsChanged?.("paused_disconnected");
        return;
      }
      rec.state = "grace_handover";
      rec.graceUntilMs = now + REMOTE_HANDOVER_GRACE_MS;
      await rec.providerHandle?.enterGraceWindow(REMOTE_HANDOVER_GRACE_MS).catch(() => undefined);
      deps.onSessionsChanged?.("grace_handover");
    },

    mintIceServers,
    checkWsUpgradeRateLimit: (clientIp: string) => wsUpgradeIpLimiter.consume(clientIp || "unknown"),
    checkClipboardRateLimit: (remoteSessionId: string) => clipboardLimiter.consume(remoteSessionId),

    listSessions(currentSid?: string): RemoteSessionView[] {
      return Array.from(sessions.values())
        .filter((s) => s.state !== "closed")
        .sort((a, b) => b.createdAtMs - a.createdAtMs)
        .map((s) => toRemoteSessionView(s, currentSid));
    },

    getSession: (remoteSessionId: string) => sessions.get(remoteSessionId),

    async probeHostRemoteHealth(host: HostNode, config: MonitorConfig): Promise<RemoteProviderHealth> {
      const provider = host.remote?.provider ?? config.modules.remoteProvider;
      if (provider === "none" || (host.remote && !host.remote.enabled)) {
        return { ok: false, provider, ready: false, error: "remote_disabled_for_host" };
      }
      const adapter = providerMap.get(provider);
      if (!adapter) return { ok: false, provider, ready: false, error: "provider_not_registered" };
      return adapter.probeHealth(host, config);
    },

    killSession: revocation.killSession,
    killBySid: revocation.killBySid,
    killExceptSid: revocation.killExceptSid,
    killBearerSessions: revocation.killBearerSessions,
    killAll: revocation.killAll,
    sweepExpired: revocation.sweepExpired,

    async close(): Promise<void> {
      if (sweepTimer) {
        clearInterval(sweepTimer);
        sweepTimer = null;
      }
      await revocation.killAll("server_shutdown");
    },
  };
}
