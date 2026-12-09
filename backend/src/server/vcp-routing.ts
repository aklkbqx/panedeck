import { existsSync, readFileSync, rmSync } from "node:fs";
import { atomicWriteJson0600 } from "../auth-net";
import { normalizeAllowedPeerUrl, parseIntStrict, toHexByte, type MonitorConfig } from "../config";
import { callPeerRelayAction, type DdcRunner, type DisplaySummary, type VcpValueEntry } from "../ddc";
import type { SystemLogger } from "../logger";

const LOCAL_DDC_SILENT_TTL_MS = 600_000;
export const PEER_UNREACHABLE_BACKOFF_MS = 15_000;

export interface VcpRoutingRuntime {
  localDdcSilentUntil: number;
  localDdcQuietUntil: number;
  peerUnreachableUntil?: number;
  lastAwakeMonitorSignature: string;
  cachedFastDdc: { key: string; value: Record<string, unknown>; at: number } | null;
  cachedDisplays: { key: string; value: unknown[]; at: number } | null;
}

export function createVcpRoutingHelpers(opts: {
  ddc: DdcRunner;
  fetchImpl: typeof fetch;
  runtime: VcpRoutingRuntime;
  waitMs?: (ms: number) => Promise<void>;
}) {
  const { ddc, fetchImpl, runtime } = opts;
  const sleepMs = opts.waitMs ?? ((ms: number) => Bun.sleep(ms));

  const invalidateDdcCache = () => {
    runtime.cachedFastDdc = null;
    runtime.cachedDisplays = null;
  };

  let lastPeerConfigKey = "";
  let lastPeerUnreachableError = "peer_unreachable";

  const peerConfigKey = (cfg: MonitorConfig): string =>
    `${cfg.peerRelay.enabled ? "1" : "0"}|${cfg.peerRelay.windowsUrl.trim()}|${cfg.peerRelay.token ?? ""}`;

  const isPeerRelayConfigured = (cfg: MonitorConfig): boolean =>
    cfg.peerRelay.enabled && Boolean(normalizeAllowedPeerUrl(cfg.peerRelay.windowsUrl));

  const markPeerAlive = () => {
    runtime.peerUnreachableUntil = 0;
  };

  const markPeerUnreachable = (cfg: MonitorConfig, err?: string, ttlMs = PEER_UNREACHABLE_BACKOFF_MS) => {
    lastPeerConfigKey = peerConfigKey(cfg);
    runtime.peerUnreachableUntil = Date.now() + Math.max(0, Math.round(ttlMs));
    lastPeerUnreachableError = err?.trim() || "peer_unreachable";
  };

  const isPeerRelayFastAvailable = (cfg: MonitorConfig): boolean => {
    if (!isPeerRelayConfigured(cfg)) return false;
    const key = peerConfigKey(cfg);
    if (lastPeerConfigKey && key !== lastPeerConfigKey) runtime.peerUnreachableUntil = 0;
    lastPeerConfigKey = key;
    return Date.now() >= (runtime.peerUnreachableUntil ?? 0);
  };

  const isLocalDdcQuiet = (): boolean => Date.now() < runtime.localDdcQuietUntil;

  const armLocalDdcQuietWindow = (ms = 5500) => {
    const clamped = Math.max(0, Math.min(20_000, Math.round(ms)));
    runtime.localDdcQuietUntil = Math.max(runtime.localDdcQuietUntil, Date.now() + clamped);
  };

  const clearLocalDdcQuietWindow = () => {
    runtime.localDdcQuietUntil = 0;
  };

  const syncAgentQuietIfPresent = (res: Record<string, unknown> | undefined): boolean => {
    if (!res) return false;
    const isQuiet = res.error === "local_ddc_quiet_window" || res.quietWindow === true;
    if (!isQuiet) return false;
    const remMs =
      typeof res.ddcQuietRemainingMs === "number" && res.ddcQuietRemainingMs > 0
        ? res.ddcQuietRemainingMs
        : typeof res.ddcQuietUntilMs === "number"
          ? Math.max(100, res.ddcQuietUntilMs - Date.now())
          : 4000;
    armLocalDdcQuietWindow(remMs);
    return true;
  };

  const isLocalDdcSilentFast = (cfg: MonitorConfig): boolean =>
    Date.now() < runtime.localDdcSilentUntil && isPeerRelayFastAvailable(cfg);

  const markLocalDdcSilent = (reasonError?: unknown) => {
    if (reasonError === "local_ddc_quiet_window") return;
    runtime.localDdcSilentUntil = Date.now() + LOCAL_DDC_SILENT_TTL_MS;
  };

  const markLocalDdcAlive = () => {
    runtime.localDdcSilentUntil = 0;
  };

  const syncDisplaySignature = (d: DisplaySummary) => {
    if (d.edidMissing) {
      armLocalDdcQuietWindow(4000);
      return;
    }
    if (d.asleep || d.physicalCount === 0) return;
    const sig = `${d.name}|${d.edidPnp ?? ""}|${d.physicalCount}`;
    if (runtime.lastAwakeMonitorSignature && sig !== runtime.lastAwakeMonitorSignature) {
      markLocalDdcAlive();
    }
    runtime.lastAwakeMonitorSignature = sig;
  };

  const writePeerVcpTracked = async (config: MonitorConfig, codeHex: string, value: number) => {
    const attempt = () =>
      callPeerRelayAction(config.peerRelay, "/vcp", {
        method: "POST",
        body: { code: codeHex, value },
        timeoutMs: 5000,
        fetchImpl,
      });
    let res = await attempt();
    if (res.status === 502 && res.data?.error === "no_ddc_monitor_responded") {
      await sleepMs(1000);
      res = await attempt();
    }
    if (res.status === 0) markPeerUnreachable(config, res.error);
    else if (res.ok) markPeerAlive();
    return res;
  };

  const readPeerVcp = async (
    config: MonitorConfig,
    codeHex: string,
    timeoutMs = 900
  ): Promise<{ ok: true; code: number; current: number; max: number } | null> => {
    if (!isPeerRelayFastAvailable(config)) return null;
    const res = await callPeerRelayAction(config.peerRelay, `/vcp?code=${encodeURIComponent(codeHex)}`, {
      method: "GET",
      timeoutMs,
      fetchImpl,
    });
    if (res.status === 0) {
      markPeerUnreachable(config, res.error);
      return null;
    }
    if (res.ok) markPeerAlive();
    if (!res.ok || typeof res.data?.current !== "number") return null;
    const codeNum = parseIntStrict(codeHex, 0, 255) ?? 0;
    return {
      ok: true,
      code: typeof res.data.code === "number" ? res.data.code : codeNum,
      current: res.data.current,
      max: typeof res.data.max === "number" ? res.data.max : 100,
    };
  };

  const readPeerVcpBatch = async (
    config: MonitorConfig,
    codes: string[],
    timeoutMs = 1800
  ): Promise<Record<string, VcpValueEntry> | null> => {
    if (!isPeerRelayFastAvailable(config)) return null;
    const normalized: string[] = [];
    for (const raw of codes) {
      const n = parseIntStrict(raw, 0, 255);
      if (n === null) continue;
      const hex = toHexByte(n);
      if (!normalized.includes(hex)) normalized.push(hex);
    }
    if (normalized.length === 0) return null;

    const batchRes = await callPeerRelayAction(
      config.peerRelay,
      `/vcp/batch?codes=${encodeURIComponent(normalized.join(","))}`,
      { method: "GET", timeoutMs, fetchImpl }
    );
    if (batchRes.status === 0) {
      markPeerUnreachable(config, batchRes.error);
      return null;
    }
    if (batchRes.ok) markPeerAlive();
    if (batchRes.ok && batchRes.data?.values && typeof batchRes.data.values === "object") {
      const out: Record<string, VcpValueEntry> = {};
      for (const [rawKey, rawItem] of Object.entries(batchRes.data.values as Record<string, unknown>)) {
        if (!rawItem || typeof rawItem !== "object") continue;
        const item = rawItem as { code?: unknown; current?: unknown; max?: unknown };
        if (typeof item.current !== "number") continue;
        const n = parseIntStrict(typeof item.code === "number" ? item.code : rawKey, 0, 255);
        if (n === null) continue;
        out[toHexByte(n)] = { code: n, current: item.current, max: typeof item.max === "number" ? item.max : 100, type: 0 };
      }
      if (Object.keys(out).length > 0) return out;
    }

    if (
      batchRes.status === 401 ||
      batchRes.status === 403 ||
      batchRes.status === 0 ||
      batchRes.status === 502 ||
      batchRes.data?.error === "no_ddc_monitor_responded"
    ) {
      return null;
    }

    const out: Record<string, VcpValueEntry> = {};
    for (let i = 0; i < normalized.length; i++) {
      const hex = normalized[i]!;
      const item = await readPeerVcp(config, hex, 700);
      if (!item && i === 0) return null;
      if (item) out[hex] = { code: item.code, current: item.current, max: item.max, type: 0 };
    }
    return Object.keys(out).length > 0 ? out : null;
  };

  const readBestVcp = async (
    config: MonitorConfig,
    codeHex: string,
    readOpts?: {
      forceLocalFirst?: boolean;
      preferPeer?: boolean;
      timeoutMs?: number;
      learnSilent?: boolean;
      serviceIndex?: number;
    }
  ): Promise<{
    ok: boolean;
    via: "local" | "windows-relay";
    current?: number;
    max?: number;
    raw?: Record<string, unknown>;
    error?: string;
  }> => {
    const localQuiet = isLocalDdcQuiet();
    if (typeof readOpts?.serviceIndex === "number" && readOpts.serviceIndex > 0) {
      if (localQuiet && !readOpts?.forceLocalFirst) {
        return { ok: false, via: "local", error: "local_ddc_quiet_window" };
      }
      const local = await ddc.run(["get", codeHex, "--service", String(readOpts.serviceIndex)]);
      if (local.ok !== false && typeof local.current === "number") {
        return {
          ok: true,
          via: "local",
          current: local.current,
          max: typeof local.max === "number" ? local.max : undefined,
          raw: local,
        };
      }
      return { ok: false, via: "local", raw: local, error: typeof local.error === "string" ? local.error : "ddc_read_failed" };
    }

    const peerAvailable = isPeerRelayFastAvailable(config);
    const peerFirst =
      !readOpts?.forceLocalFirst && peerAvailable && (readOpts?.preferPeer || localQuiet || isLocalDdcSilentFast(config));
    if (peerFirst) {
      const pr = await readPeerVcp(config, codeHex, readOpts?.timeoutMs ?? 1100);
      if (pr) return { ok: true, via: "windows-relay", current: pr.current, max: pr.max };
      if (!readOpts?.preferPeer && !localQuiet) markLocalDdcAlive();
    }
    if (localQuiet && !readOpts?.forceLocalFirst) {
      return { ok: false, via: "local", error: "local_ddc_quiet_window" };
    }
    const localArgs =
      typeof readOpts?.serviceIndex === "number" && readOpts.serviceIndex === 0
        ? ["get", codeHex, "--service", "0"]
        : ["get", codeHex];
    const local = await ddc.run(localArgs);
    if (local.ok !== false && typeof local.current === "number") {
      if (codeHex.toUpperCase() !== "0X60") markLocalDdcAlive();
      return { ok: true, via: "local", current: local.current, max: typeof local.max === "number" ? local.max : undefined, raw: local };
    }
    const isLocalQuietErr = syncAgentQuietIfPresent(local);
    if (!peerFirst && isPeerRelayFastAvailable(config)) {
      const pr = await readPeerVcp(config, codeHex, readOpts?.timeoutMs ?? 1100);
      if (pr) {
        const localErrStr = typeof local.error === "string" ? local.error : "";
        const localEndpointDead = /No responsive external DDC endpoint/i.test(localErrStr);
        if (
          !isLocalQuietErr &&
          (readOpts?.learnSilent === true ||
            (readOpts?.learnSilent !== false && (codeHex.toUpperCase() !== "0X60" || localEndpointDead)))
        ) {
          markLocalDdcSilent(localErrStr);
        }
        return { ok: true, via: "windows-relay", current: pr.current, max: pr.max };
      }
    }
    return { ok: false, via: "local", raw: local, error: typeof local.error === "string" ? local.error : "ddc_read_failed" };
  };

  const writeBestVcp = async (
    config: MonitorConfig,
    codeHex: string,
    value: number,
    writeOpts?: {
      preferPeer?: boolean;
      peerOnly?: boolean;
      respectQuietWindow?: boolean;
      serviceIndex?: number;
      learnSilent?: boolean;
    }
  ): Promise<{
    ok: boolean;
    via: "local" | "windows-relay";
    durationMs: number;
    error?: string;
    localError?: unknown;
    peerError?: string;
    peerDurationMs?: number;
    raw?: Record<string, unknown>;
  }> => {
    const t0 = Date.now();
    const localQuiet = isLocalDdcQuiet();
    if (typeof writeOpts?.serviceIndex === "number" && writeOpts.serviceIndex > 0) {
      if (writeOpts?.peerOnly) {
        return { ok: false, via: "windows-relay", durationMs: 0, error: "peer_not_applicable_secondary_display" };
      }
      if (writeOpts?.respectQuietWindow && localQuiet) {
        return { ok: false, via: "local", durationMs: 0, error: "local_ddc_quiet_window" };
      }
      const local = await ddc.run(["set", codeHex, String(value), "--service", String(writeOpts.serviceIndex)]);
      if (local.ok !== false) markLocalDdcAlive();
      return {
        ok: local.ok !== false,
        via: "local",
        durationMs: Date.now() - t0,
        error: local.ok === false ? String(local.error ?? "ddc_failed") : undefined,
        raw: local,
      };
    }

    const peerConfigured = isPeerRelayConfigured(config);
    if (writeOpts?.peerOnly) {
      if (!peerConfigured) {
        return { ok: false, via: "windows-relay", durationMs: 0, error: "peer_not_configured" };
      }
      const pr = await writePeerVcpTracked(config, codeHex, value);
      return {
        ok: pr.ok,
        via: "windows-relay",
        durationMs: Date.now() - t0,
        ...(pr.ok ? {} : { error: pr.error ?? "unreachable", peerError: pr.error ?? "unreachable", peerDurationMs: pr.durationMs }),
      };
    }

    const peerAvailable = isPeerRelayFastAvailable(config);
    const wantsPeerFirst = Boolean(
      writeOpts?.preferPeer || (writeOpts?.respectQuietWindow && localQuiet) || isLocalDdcSilentFast(config)
    );
    const peerFirst = wantsPeerFirst && peerAvailable;
    let peerErrOnFirst: string | undefined =
      wantsPeerFirst && peerConfigured && !peerAvailable ? lastPeerUnreachableError : undefined;
    let peerDurOnFirst: number | undefined =
      wantsPeerFirst && peerConfigured && !peerAvailable ? 0 : undefined;

    if (peerFirst) {
      const pr = await writePeerVcpTracked(config, codeHex, value);
      if (pr.ok) return { ok: true, via: "windows-relay", durationMs: Date.now() - t0 };
      peerErrOnFirst = pr.error ?? "unreachable";
      peerDurOnFirst = pr.durationMs;
      if (!localQuiet) markLocalDdcAlive();
    }

    if (writeOpts?.respectQuietWindow && localQuiet) {
      return {
        ok: false,
        via: "local",
        durationMs: Date.now() - t0,
        error: "local_ddc_quiet_window",
        peerError: peerErrOnFirst,
        peerDurationMs: peerDurOnFirst,
      };
    }

    const localArgs =
      typeof writeOpts?.serviceIndex === "number" && writeOpts.serviceIndex === 0
        ? ["set", codeHex, String(value), "--service", "0"]
        : ["set", codeHex, String(value)];
    const local = await ddc.run(localArgs);
    if (local.ok !== false) {
      if (codeHex.toUpperCase() !== "0X60" || !isLocalDdcSilentFast(config)) markLocalDdcAlive();
      return { ok: true, via: "local", durationMs: Date.now() - t0, peerError: peerErrOnFirst, peerDurationMs: peerDurOnFirst, raw: local };
    }
    const isLocalQuietErr = syncAgentQuietIfPresent(local);

    if (!peerFirst && isPeerRelayFastAvailable(config)) {
      const pr = await writePeerVcpTracked(config, codeHex, value);
      if (pr.ok) {
        const localErrStr = typeof local.error === "string" ? local.error : "";
        const localEndpointDead = /No responsive external DDC endpoint/i.test(localErrStr);
        if (
          !isLocalQuietErr &&
          writeOpts?.learnSilent !== false &&
          (codeHex.toUpperCase() !== "0X60" || localEndpointDead)
        ) {
          markLocalDdcSilent(localErrStr);
        }
        return { ok: true, via: "windows-relay", durationMs: Date.now() - t0 };
      }
      return {
        ok: false, via: "windows-relay", durationMs: Date.now() - t0,
        error: pr.error ?? String(local.error ?? "ddc_failed"), localError: local.error,
        peerError: pr.error ?? "unreachable", peerDurationMs: pr.durationMs, raw: local,
      };
    }

    return {
      ok: false, via: "local", durationMs: Date.now() - t0,
      error: String(local.error ?? "ddc_failed"), localError: local.error,
      peerError: peerErrOnFirst, peerDurationMs: peerDurOnFirst, raw: local,
    };
  };

  return {
    invalidateDdcCache,
    isPeerRelayConfigured,
    isPeerRelayFastAvailable,
    markPeerAlive,
    markPeerUnreachable,
    isLocalDdcQuiet,
    armLocalDdcQuietWindow,
    clearLocalDdcQuietWindow,
    syncAgentQuietIfPresent,
    isLocalDdcSilentFast,
    markLocalDdcSilent,
    markLocalDdcAlive,
    syncDisplaySignature,
    readPeerVcp,
    readPeerVcpBatch,
    readBestVcp,
    writeBestVcp,
  };
}

interface PersistedDimEntry {
  brightness: number;
  preferPeer: boolean;
  hostId: string;
}

/**
 * Coordinates safe DDC `0x10` (Luminance) dimming during headless virtual-display remote sessions
 * without touching DPMS (`0xD6`) or factory-reset registers, with crash-safe disk persistence,
 * per-monitor refcounting, and guaranteed brightness restore on shutdown/recovery.
 */
export function createMonitorPowerSaveController(opts: {
  getConfig: () => MonitorConfig;
  readBestVcp: ReturnType<typeof createVcpRoutingHelpers>["readBestVcp"];
  writeBestVcp: ReturnType<typeof createVcpRoutingHelpers>["writeBestVcp"];
  invalidateDdcCache: () => void;
  logger: SystemLogger;
  stateFilePath?: string;
}) {
  const savedMonitorBrightness = new Map<string, number>();
  const savedMeta = new Map<string, PersistedDimEntry>();
  const activeDimSessions = new Map<string, Set<string>>();
  const stateFilePath = opts.stateFilePath?.trim() ?? "";

  const persistDimState = () => {
    if (!stateFilePath) return;
    try {
      if (savedMeta.size === 0) {
        if (existsSync(stateFilePath)) rmSync(stateFilePath, { force: true });
        return;
      }
      const entries: Record<string, PersistedDimEntry> = {};
      for (const [k, v] of savedMeta.entries()) entries[k] = v;
      atomicWriteJson0600(stateFilePath, { version: 1, entries });
    } catch {
      // non-fatal on read-only fs
    }
  };

  if (stateFilePath && existsSync(stateFilePath)) {
    try {
      const parsed = JSON.parse(readFileSync(stateFilePath, "utf8")) as {
        entries?: Record<string, PersistedDimEntry>;
      };
      if (parsed.entries && typeof parsed.entries === "object") {
        for (const [k, v] of Object.entries(parsed.entries)) {
          if (v && typeof v.brightness === "number" && v.brightness > 0 && v.brightness <= 100) {
            savedMonitorBrightness.set(k, Math.round(v.brightness));
            savedMeta.set(k, {
              brightness: Math.round(v.brightness),
              preferPeer: Boolean(v.preferPeer),
              hostId: typeof v.hostId === "string" ? v.hostId : k,
            });
          }
        }
      }
    } catch {
      // ignore corrupted dim state file
    }
  }

  const warnedOrphanKeys = new Set<string>();
  const monitorKeyForHost = (hostId?: string) => hostId?.trim() || "primary";

  const handleMonitorPowerSave = async (ev: {
    action: "dim" | "restore";
    hostId: string;
    remoteSessionId: string;
    virtualDisplay: boolean;
  }): Promise<boolean> => {
    const cfg = opts.getConfig();
    const host = cfg.hosts.find((h) => h.id === ev.hostId);
    const preferPeer = host?.role === "peer";
    const monKey = monitorKeyForHost(ev.hostId);

    if (ev.action === "dim") {
      const optIn = Boolean(host?.remote?.dimPhysicalMonitor) || process.env.PANEDECK_REMOTE_DIM_MONITOR === "1";
      if (!ev.virtualDisplay || !optIn) return false;
      const existingSessions = activeDimSessions.get(monKey);
      if (savedMonitorBrightness.has(monKey) && existingSessions && existingSessions.size > 0) {
        existingSessions.add(ev.remoteSessionId);
        return true;
      }
      if (!savedMonitorBrightness.has(monKey)) {
        const cur = await opts.readBestVcp(cfg, "0x10", { preferPeer, timeoutMs: 1200 }).catch(() => null);
        if (!cur?.ok || typeof cur.current !== "number" || cur.current <= 0) {
          opts.logger.warn(
            "remote",
            "remote.monitor_dim_skipped",
            `Skipped physical monitor dim for ${ev.hostId}: unable to read current brightness (DDC 0x10)`,
            { ok: false, meta: { hostId: ev.hostId, remoteSessionId: ev.remoteSessionId, readError: cur?.error ?? "read_failed" } }
          );
          return false;
        }
        const level = Math.min(100, Math.max(1, Math.round(cur.current)));
        savedMonitorBrightness.set(monKey, level);
        savedMeta.set(monKey, { brightness: level, preferPeer, hostId: ev.hostId });
        persistDimState();
      }
      const wr = await opts.writeBestVcp(cfg, "0x10", 0, { preferPeer }).catch(() => null);
      if (wr?.ok) {
        let sessions = activeDimSessions.get(monKey);
        if (!sessions) {
          sessions = new Set();
          activeDimSessions.set(monKey, sessions);
        }
        sessions.add(ev.remoteSessionId);
        opts.invalidateDdcCache();
        opts.logger.info("remote", "remote.monitor_dim", `Dimmed physical monitor (DDC 0x10=0) for ${ev.hostId}`, {
          meta: {
            hostId: ev.hostId,
            remoteSessionId: ev.remoteSessionId,
            savedBrightness: savedMonitorBrightness.get(monKey) ?? null,
            refCount: sessions.size,
          },
        });
        return true;
      }
      if ((activeDimSessions.get(monKey)?.size ?? 0) === 0) {
        savedMonitorBrightness.delete(monKey);
        savedMeta.delete(monKey);
        persistDimState();
      }
      return false;
    }

    const sessions = activeDimSessions.get(monKey);
    if (sessions) {
      sessions.delete(ev.remoteSessionId);
      if (sessions.size > 0) return true;
      activeDimSessions.delete(monKey);
    }

    const prev = savedMonitorBrightness.get(monKey);
    if (prev === undefined) return true;
    const meta = savedMeta.get(monKey);
    const wr = await opts
      .writeBestVcp(cfg, "0x10", prev, { preferPeer: meta?.preferPeer ?? preferPeer })
      .catch(() => null);
    if (wr?.ok) {
      savedMonitorBrightness.delete(monKey);
      savedMeta.delete(monKey);
      persistDimState();
      opts.invalidateDdcCache();
      opts.logger.info("remote", "remote.monitor_restore", `Restored physical monitor brightness (DDC 0x10=${prev}) for ${ev.hostId}`, {
        meta: { hostId: ev.hostId, remoteSessionId: ev.remoteSessionId, restoredBrightness: prev },
      });
      return true;
    }
    opts.logger.warn("remote", "remote.monitor_restore_failed", `Failed restoring physical monitor brightness (DDC 0x10=${prev}); retained for retry`, {
      ok: false,
      meta: { hostId: ev.hostId, remoteSessionId: ev.remoteSessionId, targetBrightness: prev, error: wr?.error ?? "ddc_failed" },
    });
    return false;
  };

  const restoreAll = async (): Promise<void> => {
    if (savedMonitorBrightness.size === 0) return;
    activeDimSessions.clear();
    const entries = Array.from(savedMonitorBrightness.entries());
    const cfg = opts.getConfig();
    let anyRestored = false;
    for (const [monKey, prev] of entries) {
      const meta = savedMeta.get(monKey);
      const preferPeer =
        meta?.preferPeer ?? (cfg.hosts.find((h) => h.id === (meta?.hostId ?? monKey))?.role === "peer");
      const wr = await opts.writeBestVcp(cfg, "0x10", prev, { preferPeer }).catch(() => null);
      if (wr?.ok) {
        savedMonitorBrightness.delete(monKey);
        savedMeta.delete(monKey);
        anyRestored = true;
      }
    }
    persistDimState();
    if (anyRestored) opts.invalidateDdcCache();
  };

  const recoverPendingRestores = async (): Promise<void> => {
    if (savedMonitorBrightness.size === 0) return;
    const orphaned = Array.from(savedMonitorBrightness.entries()).filter(
      ([monKey]) => (activeDimSessions.get(monKey)?.size ?? 0) === 0
    );
    if (orphaned.length === 0) return;
    const unwarned = orphaned.filter(([monKey]) => !warnedOrphanKeys.has(monKey));
    if (unwarned.length > 0) {
      for (const [monKey] of unwarned) warnedOrphanKeys.add(monKey);
      opts.logger.warn(
        "remote",
        "remote.monitor_recover",
        "Detected un-restored monitor dim state from prior crash; restoring brightness"
      );
    }
    const cfg = opts.getConfig();
    let anyRestored = false;
    for (const [monKey, prev] of orphaned) {
      if ((activeDimSessions.get(monKey)?.size ?? 0) > 0) continue;
      const meta = savedMeta.get(monKey);
      const preferPeer =
        meta?.preferPeer ?? (cfg.hosts.find((h) => h.id === (meta?.hostId ?? monKey))?.role === "peer");
      const wr = await opts.writeBestVcp(cfg, "0x10", prev, { preferPeer }).catch(() => null);
      if (wr?.ok && (activeDimSessions.get(monKey)?.size ?? 0) === 0) {
        savedMonitorBrightness.delete(monKey);
        savedMeta.delete(monKey);
        warnedOrphanKeys.delete(monKey);
        anyRestored = true;
      }
    }
    if (anyRestored) {
      persistDimState();
      opts.invalidateDdcCache();
    }
  };

  return { handleMonitorPowerSave, restoreAll, recoverPendingRestores, savedMonitorBrightness };
}
