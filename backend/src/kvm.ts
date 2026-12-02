import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  getDeskflowPaths,
  normalizeAllowedPeerUrl,
  type KvmProvider,
  type PeerRelayConfig,
  type SplitLayout,
  type SplitModeConfig,
} from "./config";
import { callPeerRelayAction, HW_WORKER_BIN, type DdcRunner } from "./ddc";
import {
  invalidateNetstatSnapshotCache,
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
import { createPbpWatcher } from "./pbp-watcher";
import { createPlatformAdapter, type PlatformAdapter } from "./platform";

export {
  createPbpWatcher,
  parseNetstatTcp,
  parseNetstatUdp,
  probeHostOnline,
  probeTcp,
  renderDeskflowLayout,
  renderDeskflowSettings,
  renderInputLeapLayout,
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
}

export interface KvmController {
  getStatus(split: SplitModeConfig, provider?: KvmProvider): Promise<KvmStatus>;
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
  probeWindows(split: SplitModeConfig): Promise<boolean>;
  wakeWindows(opts?: {
    mac?: string;
    broadcast?: string;
    ddc?: DdcRunner;
  }): Promise<{ ok: boolean; via: string; output?: string; error?: string }>;
  getManualOverride(): KvmManualOverride;
  clearManualOverride(): void;
  noteWatcherState(state: PbpWatcherState, event?: string): void;
}

async function execQuiet(
  cmd: string[],
  timeoutMs = 8000
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // already exited
      }
    }, timeoutMs);
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    clearTimeout(timer);
    return { code, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err) {
    return {
      code: 127,
      stdout: "",
      stderr: err instanceof Error ? err.message : "spawn_failed",
    };
  }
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
}): KvmController {
  const paths = opts?.paths ?? getDeskflowPaths();
  const binPath = opts?.binPath ?? DESKFLOW_BIN;
  const exec = opts?.exec ?? execQuiet;
  const probeHost = opts?.probeHost ?? probeHostOnline;
  const pathExists = opts?.exists ?? existsSync;
  const waitMs = opts?.sleepMs ?? ((ms: number) => Bun.sleep(ms));
  const fetchImpl = opts?.fetchImpl ?? fetch;
  const platform = opts?.platformAdapter ?? createPlatformAdapter();
  const useCustomExecOrExists = Boolean(opts?.exec || opts?.exists);
  const uid = typeof process.getuid === "function" ? process.getuid() : 501;

  let watcherState: PbpWatcherState = "idle";
  let manualOverride: KvmManualOverride = null;
  let lastEvent: string | null = null;
  let lastChangedAt: string | null = null;
  let pendingConfigReload = false;

  const domain = () => `gui/${uid}`;
  const serviceTarget = (label: string) => `gui/${uid}/${label}`;

  const isRunning = async (label: string): Promise<boolean> => {
    const res = await exec(["launchctl", "print", serviceTarget(label)], 2500);
    if (res.code === 0 && /state\s*=\s*running/i.test(res.stdout)) return true;
    const pg = await exec(["pgrep", "-f", "deskflow-core.*server"], 2000);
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

  const writeConfigs = async (split: SplitModeConfig, provider: KvmProvider = "deskflow") => {
    if (provider === "hardware-usb" || provider === "none") {
      return { ok: true, settingsFile: paths.settingsFile, layoutFile: paths.layoutFile };
    }
    mkdirSync(paths.dir, { recursive: true });
    if (provider === "input-leap") {
      const leapFile = join(paths.dir, "input-leap.sgc");
      writeFileIfChanged(leapFile, renderInputLeapLayout(split));
      return { ok: true, settingsFile: paths.settingsFile, layoutFile: leapFile };
    }
    const layoutChanged = writeFileIfChanged(paths.layoutFile, renderDeskflowLayout(split));
    const settingsChanged = writeFileIfChanged(
      paths.settingsFile,
      renderDeskflowSettings(split, paths)
    );
    if (layoutChanged || settingsChanged) {
      pendingConfigReload = true;
    }
    return { ok: true, settingsFile: paths.settingsFile, layoutFile: paths.layoutFile };
  };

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
    const toolsDir = windowsToolsDir || "C:\\Tools\\panedeck";
    const forceFlag = action === "start" && forceRestart ? " -Force" : "";
    const remoteCmd = `powershell -NoProfile -ExecutionPolicy Bypass -File ${toolsDir}\\kvm-control.ps1 -Action ${action}${forceFlag}`;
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

  const kickstartAndWaitForPort = async (label: string, split: SplitModeConfig, peerHost: string) => {
    const kick = await exec(["launchctl", "kickstart", "-k", serviceTarget(label)], 3000);
    if (kick.code !== 0) {
      return { ok: false as const, error: kick.stderr || "launchctl_kickstart_failed", tcp: { listening: false, clientConnected: false } };
    }
    await waitMs(220);
    let tcp = await inspectTcpPort(split.deskflowPort, peerHost);
    if (!tcp.listening) {
      for (let i = 0; i < 5; i++) {
        await waitMs(200);
        tcp = await inspectTcpPort(split.deskflowPort, peerHost);
        if (tcp.listening) break;
      }
    }
    return { ok: true as const, tcp };
  };

  const start = async (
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
    if (startOpts?.manual !== undefined) {
      manualOverride = startOpts.manual ? "on" : null;
    }
    if (provider === "hardware-usb" || provider === "none") {
      return { ok: true, running: false, windowsSynced: false, windowsVia: "none" as const };
    }
    if (!useCustomExecOrExists && (platform.platform !== "darwin" || provider === "input-leap")) {
      await writeConfigs(split, provider);
      const label = split.launchAgentLabel || (provider === "input-leap" ? "input-leap" : "deskflow");
      const sRes = await platform.startKvmService(label, provider, split);
      return {
        ok: sRes.ok,
        running: sRes.ok,
        windowsSynced: false,
        windowsVia: "none" as const,
        error: sRes.error,
      };
    }
    if (!pathExists(binPath)) {
      return { ok: false, running: false, error: "deskflow_not_installed" };
    }
    if (!pathExists(paths.plistPath)) {
      return { ok: false, running: false, error: "launch_agent_plist_missing" };
    }
    await writeConfigs(split, provider);
    const label = split.launchAgentLabel || "org.deskflow.server";
    const effectiveHost = resolvePeerHostFromConfig(split.windowsHost, startOpts?.peerRelay);

    if (startOpts?.manual !== true && !startOpts?.forceRestart && !pendingConfigReload) {
      const tcp = await inspectTcpPort(split.deskflowPort, effectiveHost);
      if (tcp.listening && tcp.clientConnected) {
        return {
          ok: true,
          running: true,
          windowsSynced: true,
          windowsClientConnected: true,
          windowsVia: "none" as const,
        };
      }
    }

    const check = await exec(["launchctl", "print", serviceTarget(label)], 2500);
    if (check.code !== 0) {
      const boot = await exec(["launchctl", "bootstrap", domain(), paths.plistPath], 3000);
      if (boot.code !== 0 && !/already|exists/i.test(boot.stderr)) {
        return { ok: false, running: false, error: boot.stderr || "launchctl_bootstrap_failed" };
      }
    }

    let attempt = await kickstartAndWaitForPort(label, split, effectiveHost);
    invalidateNetstatSnapshotCache(exec);
    if (!attempt.ok) {
      return { ok: false, running: false, error: attempt.error };
    }
    // Auto-retry once if Deskflow crashed on startup (e.g. macOS event queue not ready during PBP display/USB re-attach)
    if (!attempt.tcp.listening) {
      await waitMs(650);
      const retry = await kickstartAndWaitForPort(label, split, effectiveHost);
      if (retry.ok) attempt = retry;
    }
    pendingConfigReload = false;

    const tcpAfterKick = attempt.tcp;
    const portListening = tcpAfterKick.listening;
    const running = portListening || (await isRunning(label));

    let windowsSynced = false;
    let windowsClientConnected = tcpAfterKick.clientConnected;
    let windowsVia: "windows-relay" | "ssh" | "none" = "none";
    let relayError: string | undefined;
    const hasRelay = Boolean(startOpts?.peerRelay?.enabled && normalizeAllowedPeerUrl(startOpts.peerRelay.windowsUrl));
    if (running && portListening && (hasRelay || (await probeWindows(split)))) {
      const winRes = await runWindowsKvmControl(
        "start",
        split.windowsHost,
        startOpts?.windowsSshAlias || "windows",
        split.windowsToolsDir,
        startOpts?.peerRelay,
        !tcpAfterKick.clientConnected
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

    lastChangedAt = new Date().toISOString();
    lastEvent = !running
      ? "Deskflow launch requested (verify accessibility permissions)"
      : !portListening
        ? "Deskflow started without listening port (check display / permissions)"
        : windowsClientConnected
          ? "Deskflow KVM connected"
          : windowsSynced
            ? "Deskflow started on primary and peer hosts"
            : "Deskflow server started";
    return {
      ok: running,
      running,
      windowsSynced,
      windowsClientConnected,
      windowsVia,
      relayError,
      error: !running
        ? "deskflow_exited_check_tcc_or_tls"
        : !portListening
          ? "deskflow_port_not_listening"
          : undefined,
    };
  };

  const stop = async (
    split: SplitModeConfig,
    stopOpts?: {
      manual?: boolean;
      windowsSshAlias?: string;
      peerRelay?: PeerRelayConfig;
      provider?: KvmProvider;
    }
  ) => {
    const provider = stopOpts?.provider ?? "deskflow";
    if (stopOpts?.manual !== undefined) {
      manualOverride = stopOpts.manual ? "off" : null;
    }
    if (provider === "hardware-usb" || provider === "none") {
      return { ok: true, running: false, windowsSynced: false, windowsVia: "none" as const };
    }
    if (!useCustomExecOrExists && (platform.platform !== "darwin" || provider === "input-leap")) {
      const label = split.launchAgentLabel || (provider === "input-leap" ? "input-leap" : "deskflow");
      const st = await platform.stopKvmService(label, provider);
      return {
        ok: st.ok,
        running: false,
        windowsSynced: false,
        windowsVia: "none" as const,
        error: st.error,
      };
    }
    const label = split.launchAgentLabel || "org.deskflow.server";
    const hasRelay = Boolean(stopOpts?.peerRelay?.enabled && normalizeAllowedPeerUrl(stopOpts.peerRelay.windowsUrl));

    if (stopOpts?.manual !== true) {
      const [localRunning, listening] = await Promise.all([
        isRunning(label),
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
    if (hasRelay || (await probeWindows(split))) {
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

    await exec(["launchctl", "kill", "SIGTERM", serviceTarget(label)], 2500);
    await waitMs(200);
    if (await isRunning(label)) {
      await exec(["launchctl", "bootout", serviceTarget(label)], 2500);
      await exec(["pkill", "-TERM", "-f", "deskflow-core.*server"], 2000);
      await waitMs(180);
    }

    const running = (await isRunning(label)) || (await isPortListening(split.deskflowPort));
    invalidateNetstatSnapshotCache(exec);
    if (!running) pendingConfigReload = false;
    lastChangedAt = new Date().toISOString();
    lastEvent = windowsSynced
      ? "Stopped Deskflow on primary and peer hosts"
      : "Stopped Deskflow server";
    return { ok: !running, running, windowsSynced, windowsVia, relayError };
  };

  const restart = async (
    split: SplitModeConfig,
    restartOpts?: {
      manual?: boolean;
      windowsSshAlias?: string;
      peerRelay?: PeerRelayConfig;
      provider?: KvmProvider;
    }
  ) => start(split, { ...restartOpts, forceRestart: true });

  const syncWindowsOnly = async (
    split: SplitModeConfig,
    windowsSshAlias = "windows",
    peerRelay?: PeerRelayConfig
  ) => {
    const hasRelay = Boolean(peerRelay?.enabled && normalizeAllowedPeerUrl(peerRelay.windowsUrl));
    if (!hasRelay && !(await probeWindows(split))) {
      return { ok: false, synced: false, via: "none" as const, error: "windows_offline" };
    }
    const res = await runWindowsKvmControl(
      "start",
      split.windowsHost,
      windowsSshAlias,
      split.windowsToolsDir,
      peerRelay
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
  };

  const probeWindows = async (split: SplitModeConfig): Promise<boolean> => {
    const host = split.windowsHost?.trim();
    if (!host) return false;
    return probeHost(host, [22, 445], 220);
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
    provider: KvmProvider = "deskflow"
  ): Promise<KvmStatus> => {
    if (provider === "hardware-usb" || provider === "none") {
      return {
        deskflowInstalled: false,
        plistInstalled: false,
        tlsCertPresent: false,
        serverRunning: false,
        portListening: false,
        windowsReachable: await probeWindows(split),
        windowsClientConnected: false,
        windowsHost: split.windowsHost,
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
      };
    }
    const label = split.launchAgentLabel || "org.deskflow.server";
    if (!useCustomExecOrExists && (platform.platform !== "darwin" || provider === "input-leap")) {
      const [svc, windowsReachable, tcp] = await Promise.all([
        platform.getKvmServiceStatus(label, provider),
        probeWindows(split),
        inspectTcpPort(split.deskflowPort, split.windowsHost, true),
      ]);
      return {
        deskflowInstalled: svc.installed,
        plistInstalled: svc.installed,
        tlsCertPresent: hasTlsCert(),
        serverRunning: svc.running || tcp.listening,
        portListening: tcp.listening,
        windowsReachable,
        windowsClientConnected: tcp.clientConnected,
        windowsHost: split.windowsHost,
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
      };
    }
    const [tcp, windowsReachable] = await Promise.all([
      inspectTcpPort(split.deskflowPort, split.windowsHost, true),
      probeWindows(split),
    ]);
    const serverRunning = tcp.listening ? true : await isRunning(label);
    return {
      deskflowInstalled: pathExists(binPath),
      plistInstalled: pathExists(paths.plistPath),
      tlsCertPresent: hasTlsCert(),
      serverRunning,
      portListening: tcp.listening,
      windowsReachable,
      windowsClientConnected: tcp.clientConnected,
      windowsHost: split.windowsHost,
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
  };
}
