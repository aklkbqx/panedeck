import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  getDeskflowPaths,
  normalizeAllowedPeerUrl,
  sanitizeWindowsToolsDir,
  type KvmProvider,
  type PeerRelayConfig,
  type SplitLayout,
  type SplitModeConfig,
} from "./config";
import { callPeerRelayAction, HW_WORKER_BIN, type DdcRunner } from "./ddc";
import {
  invalidateNetstatSnapshotCache,
  matchLocalTcpSockets,
  parseNetstatTcp,
  parseNetstatUdp,
  probeHostOnline,
  probeTcp,
  readNetstatSnapshot,
  renderDeskflowLayout,
  renderDeskflowSettings,
  renderInputLeapLayout,
  resolvePeerHostFromConfig,
} from "./kvm-config";
import {
  createKvmGameLockController,
  parseDeskflowActiveScreen,
  parseDeskflowCursorState,
  readDeskflowLogTail,
  type CursorLockMode,
  type CursorTargetScreen,
  type KvmGameLockStatus,
} from "./kvm-game-lock";
import { executeZeroRestartCursorControl } from "./kvm-cursor-control";
import { createPbpWatcher } from "./pbp-watcher";
import { createPlatformAdapter, type PlatformAdapter, type PlatformId } from "./platform";
import { execPlatformQuiet, sanitizeTaskOrUnitName } from "./platform/types";

export {
  createKvmGameLockController,
  createPbpWatcher,
  parseDeskflowActiveScreen,
  parseDeskflowCursorState,
  parseNetstatTcp,
  parseNetstatUdp,
  probeHostOnline,
  probeTcp,
  renderDeskflowLayout,
  renderDeskflowSettings,
  renderInputLeapLayout,
  type CursorLockMode,
  type CursorTargetScreen,
  type KvmGameLockStatus,
};

export const DESKFLOW_BIN = "/Applications/Deskflow.app/Contents/MacOS/deskflow-core";

export type PbpWatcherState = "idle" | "watching" | "pbp-active" | "fullscreen" | "disabled";
export type KvmManualOverride = "on" | "off" | null;

export interface KvmStatus {
  deskflowInstalled: boolean;
  plistInstalled: boolean;
  tlsCertPresent: boolean;
  serverRunning: boolean;
  portListening: boolean;
  windowsReachable: boolean;
  windowsClientConnected: boolean;
  windowsHost: string;
  deskflowPort: number;
  layout: SplitLayout;
  autoWatchPbp: boolean;
  autoManageDeskflow: boolean;
  autoStartDeskflowOnSplit?: boolean;
  provider?: KvmProvider;
  manualOverride: KvmManualOverride;
  watcherState: PbpWatcherState;
  lastEvent: string | null;
  lastChangedAt: string | null;
  gameLock?: KvmGameLockStatus;
}

export interface KvmController {
  getStatus(split: SplitModeConfig, provider?: KvmProvider, peerRelay?: PeerRelayConfig): Promise<KvmStatus>;
  writeConfigs(
    split: SplitModeConfig,
    provider?: KvmProvider
  ): Promise<{ ok: boolean; settingsFile: string; layoutFile: string }>;
  start(
    split: SplitModeConfig,
    opts?: {
      manual?: boolean;
      windowsSshAlias?: string;
      forceRestart?: boolean;
      peerRelay?: PeerRelayConfig;
      provider?: KvmProvider;
    }
  ): Promise<{
    ok: boolean;
    running: boolean;
    windowsSynced?: boolean;
    windowsClientConnected?: boolean;
    windowsVia?: "windows-relay" | "ssh" | "none";
    relayError?: string;
    error?: string;
  }>;
  stop(
    split: SplitModeConfig,
    opts?: {
      manual?: boolean;
      windowsSshAlias?: string;
      peerRelay?: PeerRelayConfig;
      provider?: KvmProvider;
    }
  ): Promise<{
    ok: boolean;
    running: boolean;
    windowsSynced?: boolean;
    windowsVia?: "windows-relay" | "ssh" | "none";
    relayError?: string;
    skippedAlreadyStopped?: boolean;
    error?: string;
  }>;
  restart(
    split: SplitModeConfig,
    opts?: {
      manual?: boolean;
      windowsSshAlias?: string;
      peerRelay?: PeerRelayConfig;
      provider?: KvmProvider;
    }
  ): Promise<{
    ok: boolean;
    running: boolean;
    windowsSynced?: boolean;
    windowsClientConnected?: boolean;
    windowsVia?: "windows-relay" | "ssh" | "none";
    relayError?: string;
    error?: string;
  }>;
  syncWindowsOnly(
    split: SplitModeConfig,
    windowsSshAlias?: string,
    peerRelay?: PeerRelayConfig
  ): Promise<{
    ok: boolean;
    synced: boolean;
    via?: "windows-relay" | "ssh" | "none";
    relayError?: string;
    error?: string;
  }>;
  probeWindows(split: SplitModeConfig, peerRelay?: PeerRelayConfig): Promise<boolean>;
  wakeWindows(opts?: {
    mac?: string;
    broadcast?: string;
    ddc?: DdcRunner;
  }): Promise<{ ok: boolean; via: string; output?: string; error?: string }>;
  getManualOverride(): KvmManualOverride;
  clearManualOverride(): void;
  noteWatcherState(state: PbpWatcherState, event?: string): void;
  setCursorLock?(
    mode: CursorLockMode,
    split?: SplitModeConfig,
    peerRelay?: PeerRelayConfig,
    target?: CursorTargetScreen
  ): Promise<{ ok: boolean; gameLock: KvmGameLockStatus; error?: string }>;
  stopGameLock?(): void;
}

function resolveKvmLabel(split: SplitModeConfig, provider: KvmProvider, platformId: PlatformId): string {
  const defaultLabel =
    platformId === "darwin"
      ? provider === "input-leap"
        ? "org.input-leap.server"
        : "org.deskflow.server"
      : platformId === "win32"
        ? provider === "input-leap"
          ? "PaneDeck-InputLeap"
          : "PaneDeck-KVM"
        : provider === "input-leap"
          ? "input-leap"
          : "deskflow";
  const raw = split.launchAgentLabel?.trim() ?? "";
  if (!raw || raw === "org.deskflow.server") {
    return defaultLabel;
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(raw) || raw.includes("..")) {
    return defaultLabel;
  }
  return sanitizeTaskOrUnitName(raw, defaultLabel);
}

export function createKvmController(opts?: {
  paths?: ReturnType<typeof getDeskflowPaths>;
  binPath?: string;
  platformAdapter?: PlatformAdapter;
  exec?: (
    cmd: string[],
    timeoutMs?: number
  ) => Promise<{ code: number; stdout: string; stderr: string }>;
  probeHost?: (host: string, ports?: number[], timeoutMs?: number) => Promise<boolean>;
  exists?: (path: string) => boolean;
  sleepMs?: (ms: number) => Promise<void>;
  fetchImpl?: typeof fetch;
  ddc?: Pick<DdcRunner, "run">;
}): KvmController {
  const paths = opts?.paths ?? getDeskflowPaths();
  const binPath = opts?.binPath ?? DESKFLOW_BIN;
  const exec = opts?.exec ?? execPlatformQuiet;
  const probeHost = opts?.probeHost ?? probeHostOnline;
  const pathExists = opts?.exists ?? existsSync;
  const waitMs = opts?.sleepMs ?? ((ms: number) => Bun.sleep(ms));
  const fetchImpl = opts?.fetchImpl ?? fetch;
  const platform = opts?.platformAdapter ?? createPlatformAdapter();
  const useCustomExecOrExists = Boolean(opts?.exec || opts?.exists);
  const canUseNativeSockets = Boolean(
    platform.inspectLocalSockets && (!useCustomExecOrExists || Boolean(opts?.platformAdapter?.inspectLocalSockets))
  );
  const invalidateSocketCaches = () => {
    invalidateNetstatSnapshotCache(exec);
    platform.invalidateLocalSocketsCache?.();
  };
  const uid = typeof process.getuid === "function" ? process.getuid() : 501;

  let watcherState: PbpWatcherState = "idle";
  let manualOverride: KvmManualOverride = null;
  let lastEvent: string | null = null;
  let lastChangedAt: string | null = null;
  let pendingConfigReload = false;
  let restartingService = false;
  let activeProvider: KvmProvider = "deskflow";
  let actionQueue: Promise<void> = Promise.resolve();

  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = actionQueue.then(fn, fn);
    actionQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  };

  const domain = () => `gui/${uid}`;
  const serviceTarget = (label: string) => `gui/${uid}/${sanitizeTaskOrUnitName(label, "org.deskflow.server")}`;
  const processPatternFor = (provider: KvmProvider) =>
    provider === "input-leap" ? "input-leaps" : "deskflow-core.*server";

  const isRunning = async (label: string, provider: KvmProvider = "deskflow"): Promise<boolean> => {
    const res = await exec(["launchctl", "print", serviceTarget(label)], 2500);
    if (res.code === 0 && /state\s*=\s*running/i.test(res.stdout)) return true;
    const pg = await exec(["pgrep", "-f", processPatternFor(provider)], 2000);
    return pg.code === 0 && pg.stdout.length > 0;
  };

  const hasTlsCert = (): boolean => {
    const candidates = [
      join(paths.dir, "tls", "deskflow.pem"),
      join(paths.dir, "SSL", "Deskflow.pem"),
      join(homedir(), "Library", "Deskflow", "tls", "deskflow.pem"),
    ];
    return candidates.some((p) => pathExists(p));
  };

  const writeFileIfChanged = (filePath: string, content: string): boolean => {
    try {
      if (existsSync(filePath) && readFileSync(filePath, "utf8") === content) {
        return false;
      }
    } catch {
      // fall through and write
    }
    writeFileSync(filePath, content, "utf8");
    return true;
  };

  const writeConfigsImpl = async (
    split: SplitModeConfig,
    provider: KvmProvider = "deskflow",
    lockOverride?: boolean
  ) => {
    activeProvider = provider;
    if (provider === "hardware-usb" || provider === "none") {
      return { ok: true, settingsFile: paths.settingsFile, layoutFile: paths.layoutFile };
    }
    mkdirSync(paths.dir, { recursive: true });
    if (provider === "input-leap") {
      const leapFile = join(paths.dir, "input-leap.sgc");
      if (writeFileIfChanged(leapFile, renderInputLeapLayout(split))) {
        pendingConfigReload = true;
      }
      return { ok: true, settingsFile: paths.settingsFile, layoutFile: leapFile };
    }
    const defaultLockToComputer =
      typeof lockOverride === "boolean"
        ? lockOverride
        : opts?.ddc && platform.platform === "darwin" && provider === "deskflow"
          ? false
          : gameLock.getStatus().locked;
    const layoutChanged = writeFileIfChanged(paths.layoutFile, renderDeskflowLayout(split));
    const settingsChanged = writeFileIfChanged(
      paths.settingsFile,
      renderDeskflowSettings(split, paths, { defaultLockToComputer })
    );
    if (layoutChanged || settingsChanged) {
      pendingConfigReload = true;
    }
    return { ok: true, settingsFile: paths.settingsFile, layoutFile: paths.layoutFile };
  };

  const fastKickstartDarwinService = async (
    label: string,
    provider: KvmProvider
  ): Promise<{ ok: true } | { ok: false; error: string }> => {
    const target = serviceTarget(label);
    const printRes = await exec(["launchctl", "print", target], 2500);
    const bootstrapped = printRes.code === 0;
    const runningViaLaunchd = bootstrapped && /state\s*=\s*running/i.test(printRes.stdout);
    const pg = runningViaLaunchd ? null : await exec(["pgrep", "-f", processPatternFor(provider)], 2000);
    const wasRunning = runningViaLaunchd || Boolean(pg && pg.code === 0 && pg.stdout.length > 0);
    if (wasRunning) {
      // deskflow-core v1.27 stalls on SIGTERM, causing `launchctl kickstart -k` to hit launchd's 15s ExitTimeOut
      await exec(["launchctl", "kill", "SIGKILL", target], 2000);
      await waitMs(100);
      for (let i = 0; i < 4; i++) {
        if (!(await isRunning(label, provider))) break;
        if (i === 1) {
          await exec(["pkill", "-KILL", "-f", processPatternFor(provider)], 1500);
        }
        await waitMs(80);
      }
    }
    if (!bootstrapped) {
      const boot = await exec(["launchctl", "bootstrap", domain(), paths.plistPath], 3000);
      if (boot.code !== 0 && !/already|exists/i.test(boot.stderr)) {
        return { ok: false, error: boot.stderr || "launchctl_bootstrap_failed" };
      }
    }
    let kick = await exec(["launchctl", "kickstart", target], 5000);
    if (kick.code !== 0) {
      await waitMs(150);
      kick = await exec(["launchctl", "kickstart", target], 5000);
    }
    if (kick.code !== 0) {
      return { ok: false, error: kick.stderr || "launchctl_kickstart_failed" };
    }
    return { ok: true };
  };

  const applyLockStateLocked = async (targetLocked: boolean, split: SplitModeConfig): Promise<boolean> => {
    const provider = activeProvider;
    if (provider === "hardware-usb" || provider === "none") return false;
    await writeConfigsImpl(split, provider, targetLocked);
    const label = resolveKvmLabel(split, provider, platform.platform);
    if (useCustomExecOrExists || (platform.platform === "darwin" && provider === "deskflow")) {
      restartingService = true;
      try {
        const kick = await fastKickstartDarwinService(label, provider);
        if (!kick.ok) {
          invalidateSocketCaches();
          return false;
        }
        pendingConfigReload = false;
        await waitMs(220);
        invalidateSocketCaches();
        let listening = await isPortListening(split.deskflowPort);
        if (!listening) {
          for (let i = 0; i < 5; i++) {
            await waitMs(200);
            invalidateSocketCaches();
            listening = await isPortListening(split.deskflowPort);
            if (listening) break;
          }
        }
        return listening;
      } finally {
        restartingService = false;
      }
    }
    restartingService = true;
    try {
      const res = await platform.startKvmService(label, provider, split);
      invalidateSocketCaches();
      if (res.ok) pendingConfigReload = false;
      return res.ok;
    } finally {
      restartingService = false;
    }
  };

  const applyCursorControl = (req: {
    locked: boolean;
    target: CursorTargetScreen;
    split: SplitModeConfig;
  }) =>
    enqueue(async () => {
      const provider = activeProvider;
      if (provider === "hardware-usb" || provider === "none") {
        return { ok: false, error: "kvm_provider_no_cursor_control" };
      }
      if (opts?.ddc && platform.platform === "darwin" && provider === "deskflow") {
        const cur = gameLock.getStatus();
        return executeZeroRestartCursorControl({
          ddc: opts.ddc,
          split: req.split,
          target: req.target,
          targetLocked: req.locked,
          readLogTail: () => readDeskflowLogTail(join(paths.dir, "deskflow-server.log")),
          waitMs,
          seedState: { activeScreen: cur.activeScreen, locked: cur.locked },
        });
      }
      if (req.target !== "current") {
        return { ok: false, error: "screen_switch_requires_native_input" };
      }
      const ok = await applyLockStateLocked(req.locked, req.split);
      return { ok, locked: ok ? req.locked : undefined };
    });

  const gameLock = createKvmGameLockController({ paths, applyCursorControl, fetchImpl });

  const writeConfigs = (split: SplitModeConfig, provider: KvmProvider = "deskflow") =>
    enqueue(() => writeConfigsImpl(split, provider));

  const runWindowsKvmControl = async (
    action: "start" | "stop",
    windowsHost: string,
    windowsSshAlias = "windows",
    windowsToolsDir = "C:\\Tools\\panedeck",
    peerRelay?: PeerRelayConfig,
    forceRestart = false
  ): Promise<{
    ok: boolean;
    via: "windows-relay" | "ssh" | "none";
    relayError?: string;
    error?: string;
  }> => {
    let relayError: string | undefined;
    const hasRelay = Boolean(peerRelay?.enabled && normalizeAllowedPeerUrl(peerRelay.windowsUrl));
    if (hasRelay && peerRelay) {
      const relayRes = await callPeerRelayAction(peerRelay, `/kvm/${action}`, {
        method: "POST",
        ...(action === "start" ? { body: { force: forceRestart } } : {}),
        timeoutMs: 2500,
        fetchImpl,
      });
      if (relayRes.ok) {
        return { ok: true, via: "windows-relay" };
      }
      relayError = relayRes.error ?? `relay_http_${relayRes.status}`;
    }

    const effectiveHost = resolvePeerHostFromConfig(windowsHost, peerRelay);
    if (!effectiveHost || !(await probeHost(effectiveHost, [22], 220))) {
      return {
        ok: false,
        via: "none",
        relayError,
        error: relayError ?? "windows_offline",
      };
    }

    const rawAlias = windowsSshAlias?.trim() || "windows";
    const safeAlias = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/.test(rawAlias) ? rawAlias : "windows";
    const safeAction = action === "stop" ? "stop" : "start";
    const toolsDir = sanitizeWindowsToolsDir(windowsToolsDir);
    const forceFlag = safeAction === "start" && forceRestart ? " -Force" : "";
    const remoteCmd = `powershell -NoProfile -ExecutionPolicy Bypass -File ${toolsDir}\\kvm-control.ps1 -Action ${safeAction}${forceFlag}`;
    const res = await exec(
      [
        "ssh",
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=3",
        "-o",
        "ServerAliveInterval=2",
        "--",
        safeAlias,
        remoteCmd,
      ],
      9000
    );
    return {
      ok: res.code === 0,
      via: "ssh",
      relayError,
      error: res.code === 0 ? undefined : res.stderr || res.stdout || "windows_kvm_ssh_failed",
    };
  };

  const kickstartAndWaitForPort = async (
    label: string,
    provider: KvmProvider,
    split: SplitModeConfig,
    peerHost: string
  ) => {
    const kick = await fastKickstartDarwinService(label, provider);
    if (!kick.ok) {
      return {
        ok: false as const,
        error: kick.error,
        tcp: { listening: false, clientConnected: false },
      };
    }
    await waitMs(220);
    invalidateSocketCaches();
    let tcp = await inspectTcpPort(split.deskflowPort, peerHost);
    if (!tcp.listening) {
      for (let i = 0; i < 5; i++) {
        await waitMs(200);
        invalidateSocketCaches();
        tcp = await inspectTcpPort(split.deskflowPort, peerHost);
        if (tcp.listening) break;
      }
    }
    return { ok: true as const, tcp };
  };

  const commitManualOverride = (manual: boolean | undefined, valueWhenManual: "on" | "off") => {
    if (manual !== undefined) {
      manualOverride = manual ? valueWhenManual : null;
    }
  };

  const syncWindowsAfterLocalStart = async (
    split: SplitModeConfig,
    startOpts: {
      windowsSshAlias?: string;
      peerRelay?: PeerRelayConfig;
    } | undefined,
    running: boolean,
    portListening: boolean,
    initialClientConnected: boolean,
    effectiveHost: string
  ) => {
    let windowsSynced = false;
    let windowsClientConnected = initialClientConnected;
    let windowsVia: "windows-relay" | "ssh" | "none" = "none";
    let relayError: string | undefined;
    const hasRelay = Boolean(
      startOpts?.peerRelay?.enabled && normalizeAllowedPeerUrl(startOpts.peerRelay.windowsUrl)
    );
    if (running && portListening && (hasRelay || (await probeWindows(split, startOpts?.peerRelay)))) {
      const winRes = await runWindowsKvmControl(
        "start",
        split.windowsHost,
        startOpts?.windowsSshAlias || "windows",
        split.windowsToolsDir,
        startOpts?.peerRelay,
        !initialClientConnected
      );
      windowsSynced = winRes.ok;
      windowsVia = winRes.via;
      relayError = winRes.relayError;
      if (winRes.ok && effectiveHost && !windowsClientConnected) {
        for (let i = 0; i < 12; i++) {
          if (await isClientConnected(split.deskflowPort, effectiveHost)) {
            windowsClientConnected = true;
            break;
          }
          await waitMs(250);
        }
      }
    }
    return { windowsSynced, windowsClientConnected, windowsVia, relayError };
  };

  const startImpl = async (
    split: SplitModeConfig,
    startOpts?: {
      manual?: boolean;
      windowsSshAlias?: string;
      forceRestart?: boolean;
      peerRelay?: PeerRelayConfig;
      provider?: KvmProvider;
    }
  ) => {
    const provider = startOpts?.provider ?? "deskflow";
    if (provider === "hardware-usb" || provider === "none") {
      commitManualOverride(startOpts?.manual, "on");
      return { ok: true, running: false, windowsSynced: false, windowsVia: "none" as const };
    }
    const label = resolveKvmLabel(split, provider, platform.platform);
    const effectiveHost = resolvePeerHostFromConfig(split.windowsHost, startOpts?.peerRelay);
    if (!useCustomExecOrExists && (platform.platform !== "darwin" || provider === "input-leap")) {
      await writeConfigsImpl(split, provider);
      if (startOpts?.manual !== true && !startOpts?.forceRestart && !pendingConfigReload) {
        const tcp = await inspectTcpPort(split.deskflowPort, effectiveHost);
        if (tcp.listening && tcp.clientConnected) {
          commitManualOverride(startOpts?.manual, "on");
          gameLock.syncContext({
            split,
            peerRelay: startOpts?.peerRelay,
            serverRunning: true,
            windowsClientConnected: true,
          });
          return {
            ok: true,
            running: true,
            windowsSynced: true,
            windowsClientConnected: true,
            windowsVia: "none" as const,
          };
        }
      }
      let tcp = { listening: false, clientConnected: false };
      let sRes: { ok: boolean; error?: string } = { ok: false };
      restartingService = true;
      try {
        sRes = await platform.startKvmService(label, provider, split);
        invalidateSocketCaches();
        if (!sRes.ok) {
          return {
            ok: false,
            running: false,
            windowsSynced: false,
            windowsVia: "none" as const,
            error: sRes.error,
          };
        }
        await waitMs(220);
        tcp = await inspectTcpPort(split.deskflowPort, effectiveHost);
        if (!tcp.listening) {
          for (let i = 0; i < 5; i++) {
            await waitMs(200);
            tcp = await inspectTcpPort(split.deskflowPort, effectiveHost);
            if (tcp.listening) break;
          }
        }
        pendingConfigReload = false;
      } finally {
        restartingService = false;
      }
      const svc = await platform.getKvmServiceStatus(label, provider);
      const running = tcp.listening || svc.running;
      const win = await syncWindowsAfterLocalStart(
        split,
        startOpts,
        running,
        tcp.listening,
        tcp.clientConnected,
        effectiveHost
      );
      if (running) {
        commitManualOverride(startOpts?.manual, "on");
      }
      gameLock.syncContext({
        split,
        peerRelay: startOpts?.peerRelay,
        serverRunning: running,
        windowsClientConnected: win.windowsClientConnected,
      });
      lastChangedAt = new Date().toISOString();
      lastEvent = !running
        ? `${provider} launch failed`
        : win.windowsClientConnected
          ? `${provider} KVM connected`
          : win.windowsSynced
            ? `${provider} started on primary and peer hosts`
            : `${provider} server started`;
      return {
        ok: running,
        running,
        windowsSynced: win.windowsSynced,
        windowsClientConnected: win.windowsClientConnected,
        windowsVia: win.windowsVia,
        relayError: win.relayError,
        error: !running
          ? `${provider}_failed_to_start`
          : !tcp.listening
            ? "deskflow_port_not_listening"
            : undefined,
      };
    }
    if (!pathExists(binPath)) {
      return { ok: false, running: false, error: "deskflow_not_installed" };
    }
    if (!pathExists(paths.plistPath)) {
      return { ok: false, running: false, error: "launch_agent_plist_missing" };
    }
    await writeConfigsImpl(split, provider);

    if (startOpts?.manual !== true && !startOpts?.forceRestart && !pendingConfigReload) {
      const tcp = await inspectTcpPort(split.deskflowPort, effectiveHost);
      if (tcp.listening && tcp.clientConnected) {
        commitManualOverride(startOpts?.manual, "on");
        gameLock.syncContext({
          split,
          peerRelay: startOpts?.peerRelay,
          serverRunning: true,
          windowsClientConnected: true,
        });
        return {
          ok: true,
          running: true,
          windowsSynced: true,
          windowsClientConnected: true,
          windowsVia: "none" as const,
        };
      }
    }

    let attempt: Awaited<ReturnType<typeof kickstartAndWaitForPort>>;
    restartingService = true;
    try {
      attempt = await kickstartAndWaitForPort(label, provider, split, effectiveHost);
      invalidateSocketCaches();
      if (!attempt.ok) {
        return { ok: false, running: false, error: attempt.error };
      }
      // Auto-retry once if Deskflow crashed on startup (e.g. macOS event queue not ready during PBP display/USB re-attach)
      if (!attempt.tcp.listening) {
        await waitMs(650);
        const retry = await kickstartAndWaitForPort(label, provider, split, effectiveHost);
        if (retry.ok) attempt = retry;
      }
      pendingConfigReload = false;
    } finally {
      restartingService = false;
    }

    const tcpAfterKick = attempt.tcp;
    const portListening = tcpAfterKick.listening;
    const running = portListening || (await isRunning(label, provider));

    const win = await syncWindowsAfterLocalStart(
      split,
      startOpts,
      running,
      portListening,
      tcpAfterKick.clientConnected,
      effectiveHost
    );
    if (running) {
      commitManualOverride(startOpts?.manual, "on");
    }
    gameLock.syncContext({
      split,
      peerRelay: startOpts?.peerRelay,
      serverRunning: running,
      windowsClientConnected: win.windowsClientConnected,
    });

    lastChangedAt = new Date().toISOString();
    lastEvent = !running
      ? "Deskflow launch requested (verify accessibility permissions)"
      : !portListening
        ? "Deskflow started without listening port (check display / permissions)"
        : win.windowsClientConnected
          ? "Deskflow KVM connected"
          : win.windowsSynced
            ? "Deskflow started on primary and peer hosts"
            : "Deskflow server started";
    return {
      ok: running,
      running,
      windowsSynced: win.windowsSynced,
      windowsClientConnected: win.windowsClientConnected,
      windowsVia: win.windowsVia,
      relayError: win.relayError,
      error: !running
        ? "deskflow_exited_check_tcc_or_tls"
        : !portListening
          ? "deskflow_port_not_listening"
          : undefined,
    };
  };

  const start = (
    split: SplitModeConfig,
    startOpts?: {
      manual?: boolean;
      windowsSshAlias?: string;
      forceRestart?: boolean;
      peerRelay?: PeerRelayConfig;
      provider?: KvmProvider;
    }
  ) => enqueue(() => startImpl(split, startOpts));

  const stopImpl = async (
    split: SplitModeConfig,
    stopOpts?: {
      manual?: boolean;
      windowsSshAlias?: string;
      peerRelay?: PeerRelayConfig;
      provider?: KvmProvider;
    }
  ) => {
    const provider = stopOpts?.provider ?? "deskflow";
    activeProvider = provider;
    if (provider === "hardware-usb" || provider === "none") {
      commitManualOverride(stopOpts?.manual, "off");
      gameLock.syncContext({
        split,
        peerRelay: stopOpts?.peerRelay,
        serverRunning: false,
        windowsClientConnected: false,
      });
      return { ok: true, running: false, windowsSynced: false, windowsVia: "none" as const };
    }
    const label = resolveKvmLabel(split, provider, platform.platform);
    const hasRelay = Boolean(
      stopOpts?.peerRelay?.enabled && normalizeAllowedPeerUrl(stopOpts.peerRelay.windowsUrl)
    );
    if (!useCustomExecOrExists && (platform.platform !== "darwin" || provider === "input-leap")) {
      if (stopOpts?.manual !== true) {
        const [svc, listening] = await Promise.all([
          platform.getKvmServiceStatus(label, provider),
          isPortListening(split.deskflowPort),
        ]);
        if (!svc.running && !listening) {
          pendingConfigReload = false;
          let windowsSynced = false;
          let windowsVia: "windows-relay" | "ssh" | "none" = "none";
          let relayError: string | undefined;
          if (hasRelay && stopOpts?.peerRelay) {
            const relayRes = await callPeerRelayAction(stopOpts.peerRelay, "/kvm/stop", {
              method: "POST",
              timeoutMs: 2000,
              fetchImpl,
            });
            windowsSynced = relayRes.ok;
            windowsVia = relayRes.ok ? "windows-relay" : "none";
            relayError = relayRes.ok ? undefined : relayRes.error;
          }
          invalidateSocketCaches();
          commitManualOverride(stopOpts?.manual, "off");
          gameLock.syncContext({
            split,
            peerRelay: stopOpts?.peerRelay,
            serverRunning: false,
            windowsClientConnected: false,
          });
          return {
            ok: true,
            running: false,
            windowsSynced,
            windowsVia,
            relayError,
            skippedAlreadyStopped: true,
          };
        }
      }
      let windowsSynced = false;
      let windowsVia: "windows-relay" | "ssh" | "none" = "none";
      let relayError: string | undefined;
      if (hasRelay || (await probeWindows(split, stopOpts?.peerRelay))) {
        const winRes = await runWindowsKvmControl(
          "stop",
          split.windowsHost,
          stopOpts?.windowsSshAlias || "windows",
          split.windowsToolsDir,
          stopOpts?.peerRelay
        );
        windowsSynced = winRes.ok;
        windowsVia = winRes.via;
        relayError = winRes.relayError;
      }
      const st = await platform.stopKvmService(label, provider);
      await waitMs(180);
      const [svcAfter, portStill] = await Promise.all([
        platform.getKvmServiceStatus(label, provider),
        isPortListening(split.deskflowPort),
      ]);
      const running = svcAfter.running || portStill;
      invalidateSocketCaches();
      if (!running) {
        pendingConfigReload = false;
        commitManualOverride(stopOpts?.manual, "off");
        gameLock.syncContext({
          split,
          peerRelay: stopOpts?.peerRelay,
          serverRunning: false,
          windowsClientConnected: false,
        });
      }
      return {
        ok: st.ok && !running,
        running,
        windowsSynced,
        windowsVia,
        relayError,
        error: st.error,
      };
    }

    if (stopOpts?.manual !== true) {
      const [localRunning, listening] = await Promise.all([
        isRunning(label, provider),
        isPortListening(split.deskflowPort),
      ]);
      if (!localRunning && !listening) {
        pendingConfigReload = false;
        let windowsSynced = false;
        let windowsVia: "windows-relay" | "ssh" | "none" = "none";
        let relayError: string | undefined;
        if (hasRelay && stopOpts?.peerRelay) {
          const relayRes = await callPeerRelayAction(stopOpts.peerRelay, "/kvm/stop", {
            method: "POST",
            timeoutMs: 2000,
            fetchImpl,
          });
          windowsSynced = relayRes.ok;
          windowsVia = relayRes.ok ? "windows-relay" : "none";
          relayError = relayRes.ok ? undefined : relayRes.error;
        }
        invalidateSocketCaches();
        commitManualOverride(stopOpts?.manual, "off");
        gameLock.syncContext({
          split,
          peerRelay: stopOpts?.peerRelay,
          serverRunning: false,
          windowsClientConnected: false,
        });
        return {
          ok: true,
          running: false,
          windowsSynced,
          windowsVia,
          relayError,
          skippedAlreadyStopped: true,
        };
      }
    }

    let windowsSynced = false;
    let windowsVia: "windows-relay" | "ssh" | "none" = "none";
    let relayError: string | undefined;
    if (hasRelay || (await probeWindows(split, stopOpts?.peerRelay))) {
      const winRes = await runWindowsKvmControl(
        "stop",
        split.windowsHost,
        stopOpts?.windowsSshAlias || "windows",
        split.windowsToolsDir,
        stopOpts?.peerRelay
      );
      windowsSynced = winRes.ok;
      windowsVia = winRes.via;
      relayError = winRes.relayError;
    }

    const pattern = processPatternFor(provider);
    await exec(["launchctl", "kill", "SIGTERM", serviceTarget(label)], 2500);
    await waitMs(200);
    if (await isRunning(label, provider)) {
      await exec(["launchctl", "bootout", serviceTarget(label)], 2500);
      await exec(["pkill", "-TERM", "-f", pattern], 2000);
      await waitMs(180);
    }
    if ((await isRunning(label, provider)) || (await isPortListening(split.deskflowPort))) {
      await exec(["launchctl", "kill", "SIGKILL", serviceTarget(label)], 2000);
      await exec(["pkill", "-KILL", "-f", pattern], 1500);
      await waitMs(120);
    }

    const running = (await isRunning(label, provider)) || (await isPortListening(split.deskflowPort));
    invalidateSocketCaches();
    if (!running) {
      pendingConfigReload = false;
      commitManualOverride(stopOpts?.manual, "off");
      gameLock.syncContext({
        split,
        peerRelay: stopOpts?.peerRelay,
        serverRunning: false,
        windowsClientConnected: false,
      });
    }
    lastChangedAt = new Date().toISOString();
    lastEvent = windowsSynced
      ? "Stopped Deskflow on primary and peer hosts"
      : "Stopped Deskflow server";
    return { ok: !running, running, windowsSynced, windowsVia, relayError };
  };

  const stop = (
    split: SplitModeConfig,
    stopOpts?: {
      manual?: boolean;
      windowsSshAlias?: string;
      peerRelay?: PeerRelayConfig;
      provider?: KvmProvider;
    }
  ) => enqueue(() => stopImpl(split, stopOpts));

  const restart = (
    split: SplitModeConfig,
    restartOpts?: {
      manual?: boolean;
      windowsSshAlias?: string;
      peerRelay?: PeerRelayConfig;
      provider?: KvmProvider;
    }
  ) => enqueue(() => startImpl(split, { ...restartOpts, forceRestart: true }));

  const syncWindowsOnly = (
    split: SplitModeConfig,
    windowsSshAlias = "windows",
    peerRelay?: PeerRelayConfig
  ) =>
    enqueue(async () => {
      const hasRelay = Boolean(peerRelay?.enabled && normalizeAllowedPeerUrl(peerRelay.windowsUrl));
      if (!hasRelay && !(await probeWindows(split, peerRelay))) {
        return { ok: false, synced: false, via: "none" as const, error: "windows_offline" };
      }
      const res = await runWindowsKvmControl(
        "start",
        split.windowsHost,
        windowsSshAlias,
        split.windowsToolsDir,
        peerRelay,
        true
      );
      if (res.ok) {
        lastChangedAt = new Date().toISOString();
        lastEvent = "Peer online — synced Deskflow client";
      }
      return {
        ok: res.ok,
        synced: res.ok,
        via: res.via,
        relayError: res.relayError,
        error: res.error,
      };
    });

  const probeWindows = async (split: SplitModeConfig, peerRelay?: PeerRelayConfig): Promise<boolean> => {
    const host = resolvePeerHostFromConfig(split.windowsHost, peerRelay);
    if (host && (await probeHost(host, [22, 445], 220))) return true;
    if (peerRelay?.enabled && normalizeAllowedPeerUrl(peerRelay.windowsUrl)) {
      const h = await callPeerRelayAction(peerRelay, "/health", {
        method: "GET",
        timeoutMs: 450,
        fetchImpl,
      });
      return h.ok;
    }
    return false;
  };

  const wakeWindows = async (wakeOpts?: {
    mac?: string;
    broadcast?: string;
    ddc?: DdcRunner;
  }) => {
    const mac = wakeOpts?.mac?.trim() ?? "";
    if (!mac) {
      return { ok: false, via: "none", error: "missing_wol_mac" };
    }
    const wolArgs = [
      "wol",
      mac,
      ...(wakeOpts?.broadcast?.trim() ? [wakeOpts.broadcast.trim()] : []),
    ];
    if (wakeOpts?.ddc) {
      const res = await wakeOpts.ddc.run(wolArgs);
      return {
        ok: Boolean(res.ok),
        via: typeof res.via === "string" ? res.via : "panedeck-hw-wol",
        ...(res.error ? { error: String(res.error) } : {}),
      };
    }
    if (pathExists(HW_WORKER_BIN)) {
      const res = await exec([HW_WORKER_BIN, ...wolArgs], 6000);
      return {
        ok: res.code === 0,
        via: "panedeck-hw-wol",
        output: res.stdout || undefined,
        error: res.code === 0 ? undefined : res.stderr || "wol_failed",
      };
    }
    return { ok: false, via: "none", error: "hw_worker_unavailable" };
  };

  const matchesRemotePeer = (line: string, host: string): boolean => {
    if (!host) return false;
    return (
      line.includes(`->${host}:`) ||
      line.includes(`->[${host}]:`) ||
      line.includes(`->[::ffff:${host}]:`)
    );
  };

  const inspectTcpPort = async (
    port: number,
    clientHost: string,
    useCache = false
  ): Promise<{ listening: boolean; clientConnected: boolean }> => {
    if (canUseNativeSockets && platform.inspectLocalSockets) {
      const nativeSnap = await platform.inspectLocalSockets([port], { useCache });
      if (nativeSnap) {
        const parsed = matchLocalTcpSockets(nativeSnap.tcp, port, clientHost);
        return { listening: parsed.listening, clientConnected: parsed.peerEstablished };
      }
    }
    const snap = await readNetstatSnapshot(exec, "tcp", { useCache });
    if (snap !== null) {
      const parsed = parseNetstatTcp(snap, port, clientHost);
      return { listening: parsed.listening, clientConnected: parsed.peerEstablished };
    }
    const res = await exec(["lsof", "-nP", `-iTCP:${port}`], 2000);
    if (res.code !== 0 || !res.stdout) {
      return { listening: false, clientConnected: false };
    }
    const cleanHost = clientHost.trim();
    let listening = false;
    let clientConnected = false;
    for (const line of res.stdout.split("\n")) {
      if (line.includes("(LISTEN)")) {
        listening = true;
      } else if (cleanHost && line.includes("(ESTABLISHED)") && matchesRemotePeer(line, cleanHost)) {
        clientConnected = true;
      }
    }
    return { listening, clientConnected };
  };

  const isPortListening = async (port: number): Promise<boolean> => {
    const res = await inspectTcpPort(port, "");
    return res.listening;
  };

  const isClientConnected = async (port: number, clientIp: string): Promise<boolean> => {
    if (!clientIp.trim()) return false;
    const res = await inspectTcpPort(port, clientIp);
    return res.clientConnected;
  };

  const getStatus = async (
    split: SplitModeConfig,
    provider: KvmProvider = "deskflow",
    peerRelay?: PeerRelayConfig
  ): Promise<KvmStatus> => {
    activeProvider = provider;
    const effectiveHost = resolvePeerHostFromConfig(split.windowsHost, peerRelay);
    if (provider === "hardware-usb" || provider === "none") {
      gameLock.syncContext({
        split,
        peerRelay,
        serverRunning: false,
        windowsClientConnected: false,
      });
      return {
        deskflowInstalled: false,
        plistInstalled: false,
        tlsCertPresent: false,
        serverRunning: false,
        portListening: false,
        windowsReachable: await probeWindows(split, peerRelay),
        windowsClientConnected: false,
        windowsHost: effectiveHost || split.windowsHost,
        deskflowPort: split.deskflowPort,
        layout: split.layout,
        autoWatchPbp: split.autoWatchPbp,
        autoManageDeskflow: split.autoManageDeskflow,
        autoStartDeskflowOnSplit: split.autoStartDeskflowOnSplit,
        provider,
        manualOverride,
        watcherState: split.autoWatchPbp ? watcherState : "disabled",
        lastEvent,
        lastChangedAt,
        gameLock: gameLock.getStatus(),
      };
    }
    const label = resolveKvmLabel(split, provider, platform.platform);
    if (!useCustomExecOrExists && (platform.platform !== "darwin" || provider === "input-leap")) {
      const [svc, windowsReachable, tcp] = await Promise.all([
        platform.getKvmServiceStatus(label, provider),
        probeWindows(split, peerRelay),
        inspectTcpPort(split.deskflowPort, effectiveHost, true),
      ]);
      const serverRunning = svc.running || tcp.listening;
      if (!restartingService) {
        gameLock.syncContext({
          split,
          peerRelay,
          serverRunning,
          windowsClientConnected: tcp.clientConnected,
        });
      }
      return {
        deskflowInstalled: svc.installed,
        plistInstalled: svc.installed,
        tlsCertPresent: hasTlsCert(),
        serverRunning,
        portListening: tcp.listening,
        windowsReachable,
        windowsClientConnected: tcp.clientConnected,
        windowsHost: effectiveHost || split.windowsHost,
        deskflowPort: split.deskflowPort,
        layout: split.layout,
        autoWatchPbp: split.autoWatchPbp,
        autoManageDeskflow: split.autoManageDeskflow,
        autoStartDeskflowOnSplit: split.autoStartDeskflowOnSplit,
        provider,
        manualOverride,
        watcherState: split.autoWatchPbp ? watcherState : "disabled",
        lastEvent,
        lastChangedAt,
        gameLock: gameLock.getStatus(),
      };
    }
    const [tcp, windowsReachable] = await Promise.all([
      inspectTcpPort(split.deskflowPort, effectiveHost, true),
      probeWindows(split, peerRelay),
    ]);
    const serverRunning = tcp.listening ? true : await isRunning(label, provider);
    if (!restartingService) {
      gameLock.syncContext({
        split,
        peerRelay,
        serverRunning,
        windowsClientConnected: tcp.clientConnected,
      });
    }
    return {
      deskflowInstalled: pathExists(binPath),
      plistInstalled: pathExists(paths.plistPath),
      tlsCertPresent: hasTlsCert(),
      serverRunning,
      portListening: tcp.listening,
      windowsReachable,
      windowsClientConnected: tcp.clientConnected,
      windowsHost: effectiveHost || split.windowsHost,
      deskflowPort: split.deskflowPort,
      layout: split.layout,
      autoWatchPbp: split.autoWatchPbp,
      autoManageDeskflow: split.autoManageDeskflow,
      autoStartDeskflowOnSplit: split.autoStartDeskflowOnSplit,
      provider,
      manualOverride,
      watcherState: split.autoWatchPbp ? watcherState : "disabled",
      lastEvent,
      lastChangedAt,
      gameLock: gameLock.getStatus(),
    };
  };

  const noteWatcherState = (state: PbpWatcherState, event?: string) => {
    watcherState = state;
    if (event) {
      lastEvent = event;
      lastChangedAt = new Date().toISOString();
    }
  };

  return {
    getStatus,
    writeConfigs,
    start,
    stop,
    restart,
    syncWindowsOnly,
    probeWindows,
    wakeWindows,
    getManualOverride: () => manualOverride,
    clearManualOverride: () => {
      manualOverride = null;
    },
    noteWatcherState,
    setCursorLock: gameLock.setManualLock,
    stopGameLock: gameLock.stop,
  };
}
