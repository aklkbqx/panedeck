import { safeStringEqual } from "../auth-net";
import type { RemoteProvider } from "../config";
import { classifyExpiredSession, discardPendingProviderFrames } from "./session-lifecycle";
import {
  safeCloseSignalSocket,
  safeSendSignalJson,
  type RemoteTicketStore,
  type SlidingRateLimiter,
} from "./ticket-store";
import {
  WS_CLOSE_REMOTE_KILLED,
  type RemoteControllerDeps,
  type RemoteProviderAdapter,
  type RemoteSessionRecord,
} from "./types";

export interface SessionRevocationContext {
  sessions: Map<string, RemoteSessionRecord>;
  ticketStore: RemoteTicketStore;
  providerMap: Map<RemoteProvider, RemoteProviderAdapter>;
  providerList: RemoteProviderAdapter[];
  idrRequested: Set<string>;
  dimmedHosts: Set<string>;
  dimmedSessionIds: Set<string>;
  clipboardLimiter: SlidingRateLimiter;
  iceRestartLimiter: SlidingRateLimiter;
  nowMs: () => number;
  deps: RemoteControllerDeps;
  bumpBearerTokenGen: () => void;
}

export function isVirtualDisplaySession(rec: RemoteSessionRecord): boolean {
  if (rec.provider === "touchpad-only") return false;
  if (rec.provider === "apollo-webrtc") return rec.remoteConfig.virtualDisplay !== false;
  return Boolean(rec.remoteConfig.virtualDisplay);
}

export function shouldDimPhysicalMonitor(rec: RemoteSessionRecord): boolean {
  if (!isVirtualDisplaySession(rec)) return false;
  return rec.remoteConfig.dimPhysicalMonitor === true || process.env.PANEDECK_REMOTE_DIM_MONITOR === "1";
}

async function restoreDimmedHost(
  ctx: SessionRevocationContext,
  hostId: string,
  remoteSessionId: string,
  virtualDisplay: boolean,
  isClosingSession = false
): Promise<void> {
  const wasSessionDimmed = isClosingSession ? ctx.dimmedSessionIds.delete(remoteSessionId) : false;
  if (!ctx.dimmedHosts.has(hostId)) return;
  const hasOtherDimmed = Array.from(ctx.sessions.values()).some(
    (s) =>
      s.hostId === hostId &&
      s.state !== "closed" &&
      s.state !== "pending_auth" &&
      shouldDimPhysicalMonitor(s)
  );
  if (!isClosingSession && hasOtherDimmed) return;
  if (isClosingSession && hasOtherDimmed && !wasSessionDimmed) return;
  if (!ctx.deps.onMonitorPowerSave) {
    if (!hasOtherDimmed) ctx.dimmedHosts.delete(hostId);
    return;
  }
  try {
    const restored = await ctx.deps.onMonitorPowerSave({
      action: "restore",
      hostId,
      remoteSessionId,
      virtualDisplay,
    });
    if (!hasOtherDimmed && restored !== false) {
      ctx.dimmedHosts.delete(hostId);
    }
  } catch {
    // Keep host in dimmedHosts so a subsequent sweep/shutdown retry can restore physical brightness
  }
}

async function maybeRestoreMonitorBrightness(
  ctx: SessionRevocationContext,
  rec: RemoteSessionRecord
): Promise<void> {
  await restoreDimmedHost(ctx, rec.hostId, rec.remoteSessionId, isVirtualDisplaySession(rec), true);
}

async function retryOrphanedDimmedHosts(ctx: SessionRevocationContext, reason: string): Promise<void> {
  for (const hostId of Array.from(ctx.dimmedHosts)) {
    await restoreDimmedHost(ctx, hostId, reason, true, false);
  }
}

export async function terminateRemoteSession(
  ctx: SessionRevocationContext,
  rec: RemoteSessionRecord,
  reason: string,
  closeCode: number
): Promise<void> {
  if (rec.state === "closed") return;
  rec.state = "closed";
  rec.closeReason = reason;
  ctx.sessions.delete(rec.remoteSessionId);
  ctx.idrRequested.delete(rec.remoteSessionId);
  ctx.clipboardLimiter.clearKey(rec.remoteSessionId);
  ctx.iceRestartLimiter.clearKey(rec.remoteSessionId);
  ctx.ticketStore.clearForSession(rec.remoteSessionId);
  discardPendingProviderFrames(rec.remoteSessionId);

  const sock = rec.signalSocket;
  rec.signalSocket = null;
  safeCloseSignalSocket(sock, closeCode, reason);

  const handle = rec.providerHandle;
  rec.providerHandle = null;
  if (handle) {
    await handle.close(reason).catch(() => undefined);
  } else {
    await ctx.providerMap
      .get(rec.provider)
      ?.onSessionRevoked?.(rec.remoteSessionId, reason)
      .catch(() => undefined);
  }

  await maybeRestoreMonitorBrightness(ctx, rec);

  if (
    (reason === "idle_timeout" || reason === "pause_timeout") &&
    rec.lockOnDisconnect &&
    ctx.deps.onLockHost
  ) {
    await ctx.deps.onLockHost(rec.hostId).catch(() => undefined);
  }
}

export async function sweepExpiredSessions(ctx: SessionRevocationContext): Promise<void> {
  ctx.ticketStore.pruneExpired();
  const now = ctx.nowMs();
  let terminatedAny = false;

  for (const rec of Array.from(ctx.sessions.values())) {
    const verdict = classifyExpiredSession(rec, now);
    if (!verdict) continue;
    if (verdict.warnRemainingSec !== undefined) {
      rec.idleWarningSent = true;
      safeSendSignalJson(rec.signalSocket, {
        type: "idle_warning",
        remainingSec: verdict.warnRemainingSec,
      });
      continue;
    }
    const durationSec = Math.max(0, Math.round((now - rec.createdAtMs) / 1000));
    await terminateRemoteSession(ctx, rec, verdict.reason, verdict.code);
    terminatedAny = true;
    if (verdict.auditKind) {
      ctx.deps.onAudit?.({
        kind: verdict.auditKind,
        ok: true,
        clientIp: rec.clientIp,
        sidPrefix: rec.sidPrefix,
        detail: `rsid=${rec.remoteSessionId.slice(0, 8)} durationSec=${durationSec} reason=${verdict.reason}`,
      });
    }
  }
  if (terminatedAny) ctx.deps.onSessionsChanged?.("sweep_expired");
  await retryOrphanedDimmedHosts(ctx, "sweep_restore_retry");
  if (ctx.deps.onRecoverPendingMonitorRestores) {
    try {
      await ctx.deps.onRecoverPendingMonitorRestores();
    } catch {
      // Keep sweep loop resilient; transient restore failures retry on next sweep
    }
  }
}

async function killMatchingSessions(
  ctx: SessionRevocationContext,
  predicate: (rec: RemoteSessionRecord) => boolean,
  reason: string
): Promise<number> {
  let killed = 0;
  for (const rec of Array.from(ctx.sessions.values())) {
    if (predicate(rec)) {
      await terminateRemoteSession(ctx, rec, reason, WS_CLOSE_REMOTE_KILLED);
      killed++;
    }
  }
  if (killed > 0) ctx.deps.onSessionsChanged?.(reason);
  return killed;
}

/**
 * Cohesive session termination, expiry sweeping, and revocation operations for `RemoteController`.
 */
export function createSessionRevocationOps(ctx: SessionRevocationContext) {
  return {
    terminateSession: (rec: RemoteSessionRecord, reason: string, closeCode: number) =>
      terminateRemoteSession(ctx, rec, reason, closeCode),
    sweepExpired: () => sweepExpiredSessions(ctx),

    async killSession(
      remoteSessionId: string,
      reason: string,
      closeCode = WS_CLOSE_REMOTE_KILLED
    ): Promise<boolean> {
      const rec = ctx.sessions.get(remoteSessionId);
      if (!rec) return false;
      await terminateRemoteSession(ctx, rec, reason, closeCode);
      ctx.deps.onSessionsChanged?.("killed");
      return true;
    },

    async killBySid(sid: string, reason: string): Promise<number> {
      ctx.ticketStore.clearForSid(sid);
      return killMatchingSessions(
        ctx,
        (rec) => !rec.viaBearer && safeStringEqual(rec.sid, sid),
        reason
      );
    },

    async killExceptSid(keepSid: string, reason: string): Promise<number> {
      ctx.ticketStore.clearExceptSid(keepSid);
      return killMatchingSessions(
        ctx,
        (rec) => rec.viaBearer || !safeStringEqual(rec.sid, keepSid),
        reason
      );
    },

    async killBearerSessions(reason: string): Promise<number> {
      ctx.bumpBearerTokenGen();
      ctx.ticketStore.clearForSid("bearer");
      return killMatchingSessions(ctx, (rec) => rec.viaBearer, reason);
    },

    async killAll(reason: string): Promise<{ killed: number; ticketsCleared: number }> {
      const ticketsCleared = ctx.ticketStore.clearAll();
      let killed = 0;
      for (const rec of Array.from(ctx.sessions.values())) {
        await terminateRemoteSession(ctx, rec, reason, WS_CLOSE_REMOTE_KILLED);
        killed++;
      }
      for (const adapter of new Set<RemoteProviderAdapter>(ctx.providerList)) {
        await adapter.killAllSessions?.(reason).catch(() => undefined);
      }
      await retryOrphanedDimmedHosts(ctx, reason);
      if (killed > 0 || ticketsCleared > 0) ctx.deps.onSessionsChanged?.("kill_all");
      return { killed, ticketsCleared };
    },
  };
}
