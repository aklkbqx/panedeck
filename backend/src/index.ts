import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHardwareAgentApp } from "./agent";
import { createApp } from "./app";
import { createAudioController } from "./audio";
import { createConfigStore } from "./config";
import { createNativeDdcRunner, inspectDisplaySummary } from "./ddc";
import { createDemoDeps, createDemoPowerManager } from "./demo";
import { createRemoteGatewayApp } from "./gateway";
import { createKvmController, createPbpWatcher } from "./kvm";
import { SystemLogger } from "./logger";
import { createPlatformAdapter } from "./platform";
import { loadCommunityProfiles } from "./profiles";
import { createRemotePrimaryDeps, resolveEffectivePrimaryRelay } from "./remote-primary";

function readArgValue(flag: string): string | null {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1]! : null;
}

function readPortArg(): number | null {
  const raw = readArgValue("--port");
  if (!raw) return null;
  const p = Number.parseInt(raw, 10);
  return Number.isInteger(p) && p > 0 && p < 65536 ? p : null;
}

const isGateway =
  process.argv.includes("--gateway") || process.env.PANEDECK_RUNTIME_MODE === "gateway";
const isAgent =
  !isGateway && (process.argv.includes("--agent") || process.env.PANEDECK_RUNTIME_MODE === "agent");

if (isGateway) {
  const gatewayPort = readPortArg() ?? (Number(process.env.PANEDECK_GATEWAY_PORT ?? 3860) || 3860);
  const tokenFilePath = readArgValue("--token-file") ?? undefined;
  const gateway = createRemoteGatewayApp({ tokenFilePath });
  gateway.app.listen({ port: gatewayPort, hostname: "127.0.0.1" });
  console.log(
    `\n  PaneDeck Remote Video Gateway listening on http://127.0.0.1:${gatewayPort} (loopback-only, X-Gateway-Token protected)\n`
  );
  const stopGateway = async () => {
    gateway.close();
    await gateway.app.stop();
    process.exit(0);
  };
  process.on("SIGTERM", stopGateway);
  process.on("SIGINT", stopGateway);
} else if (isAgent) {
  const agentPort = readPortArg() ?? Number(process.env.PANEDECK_AGENT_PORT ?? process.env.PORT ?? 3850);
  const agentHost = readArgValue("--host") ?? process.env.HOST ?? "0.0.0.0";
  const tokenFilePath = readArgValue("--token-file") ?? undefined;
  const agent = createHardwareAgentApp({ tokenFilePath });
  agent.app.listen({ port: agentPort, hostname: agentHost });
  console.log(`\n  PaneDeck Hardware Node Agent listening on http://${agentHost}:${agentPort} (LAN-only, X-Relay-Token protected)\n`);
  const stopAgent = async () => {
    agent.close();
    await agent.app.stop();
    process.exit(0);
  };
  process.on("SIGTERM", stopAgent);
  process.on("SIGINT", stopAgent);
} else {
  const isDemo = process.argv.includes("--demo") || process.env.PANEDECK_DEMO === "1";
  const demoCfgPath = isDemo ? join(tmpdir(), `panedeck-demo-${process.pid}.json`) : undefined;
  if (isDemo) process.env.PANEDECK_HW_SIM = "1";

  const store = createConfigStore(demoCfgPath);
  const initialCfg = store.read();
  const isHub =
    !isDemo &&
    (process.argv.includes("--hub") ||
      process.env.PANEDECK_RUNTIME_MODE === "hub" ||
      resolveEffectivePrimaryRelay(initialCfg).enabled);

  const port = readPortArg() ?? Number(process.env.PORT ?? 3190);
  const hostname = isDemo ? "127.0.0.1" : (process.env.HOST ?? (isHub ? "0.0.0.0" : "127.0.0.1"));

  let draining = false;
  const demo = isDemo ? createDemoDeps() : null;
  const remotePrimary = isHub ? createRemotePrimaryDeps({ getConfig: () => store.read() }) : null;
  const ddc = demo?.ddc ?? remotePrimary?.ddc ?? createNativeDdcRunner();
  const platform =
    remotePrimary?.platformAdapter ?? (!isDemo ? createPlatformAdapter(process.platform, { ddc }) : undefined);
  const kvm =
    demo?.kvm ??
    remotePrimary?.kvm ??
    createKvmController({ ddc, ...(platform ? { platformAdapter: platform } : {}) });
  const audio =
    demo?.audio ??
    remotePrimary?.audio ??
    createAudioController(platform ? { platformAdapter: platform } : undefined);
  const logger = new SystemLogger(isDemo ? { filePath: "" } : undefined);

  let syncPbpObserved: ((inPbp: boolean) => void) | null = null;
  let beginPbpTransition: (() => void) | null = null;
  let endPbpTransition: ((inPbp?: boolean) => void) | null = null;
  let emitRealtimeStateChanged: ((reason: string) => void) | null = null;
  let emitRealtimeEvent: ((eventType: string, payload: Record<string, unknown>) => void) | null = null;
  let shutdownRealtime: (() => void | Promise<void>) | null = null;

  const demoPowerManager = demo
    ? createDemoPowerManager({
        getConfig: () => store.read(),
        emitEvent: (eventType, payload) => emitRealtimeEvent?.(eventType, payload),
        logger,
        ddc,
        discoverPeers: demo.peerDiscoverer!,
      })
    : undefined;

  const app = createApp({
    port,
    configPath: demoCfgPath,
    authDisabled: isDemo,
    ddc,
    kvm,
    audio,
    ...(demoPowerManager ? { powerManager: demoPowerManager } : {}),
    ...(remotePrimary
      ? {
          runtimeMode: "hub" as const,
          platformAdapter: remotePrimary.platformAdapter,
          displayInspector: remotePrimary.displayInspector,
          displaysInspector: remotePrimary.displaysInspector,
          usbInspector: remotePrimary.usbInspector,
          holdDisplayWake: remotePrimary.holdDisplayWake,
          primaryHealthInspector: remotePrimary.primaryHealthInspector,
          revivePeerRelay: remotePrimary.revivePeerRelay,
        }
      : platform
        ? { platformAdapter: platform }
        : {}),
    ...(demo
      ? {
          displayInspector: demo.displayInspector,
          displaysInspector: demo.displaysInspector,
          usbInspector: demo.usbInspector,
          peerDiscoverer: demo.peerDiscoverer,
          holdDisplayWake: demo.holdDisplayWake,
          sleepMs: demo.sleepMs,
        }
      : {}),
    logger,
    isDraining: () => draining,
    onModeTransitionStart: () => beginPbpTransition?.(),
    onModeTransition: (mode) => syncPbpObserved?.(mode === "split"),
    onModeTransitionEnd: (mode, ok) => endPbpTransition?.(ok ? mode === "split" : undefined),
    onAppReady: (hooks) => {
      emitRealtimeStateChanged = hooks.emitStateChanged;
      emitRealtimeEvent = hooks.emitEvent ?? null;
      shutdownRealtime = hooks.shutdownRealtime;
    },
  });

  const pbpWatcher = !isDemo
    ? createPbpWatcher({
        getSplitConfig: () => store.read().split,
        getAudioConfig: () => store.read().audio,
        getPeerRelayConfig: () => store.read().peerRelay,
        getModulesConfig: () => store.read().modules,
        getMonitorName: () => store.read().monitorName,
        getProfile: () => {
          const id = store.read().profileId;
          return loadCommunityProfiles().find((p) => p.id === id);
        },
        inspectDisplay: () => (remotePrimary ? remotePrimary.displayInspector() : inspectDisplaySummary(ddc)),
        inspectUsb: () =>
          remotePrimary
            ? remotePrimary.usbInspector()
            : platform!.inspectUsbHub(store.read().usbHubBinding),
        kvm,
        audio,
        autoMirror: () => ddc.run(["mirror"]),
        onStateChanged: (reason) => emitRealtimeStateChanged?.(reason),
        logger,
        intervalMs: isHub ? 5000 : 4000,
      })
    : null;

  if (pbpWatcher) {
    syncPbpObserved = pbpWatcher.syncObservedPbp;
    beginPbpTransition = pbpWatcher.beginModeTransition;
    endPbpTransition = pbpWatcher.endModeTransition;
    pbpWatcher.start();
  }

  app.listen({ port, hostname });

  const cfg = store.read();
  logger.info(
    "system",
    "server.start",
    `PaneDeck listening on http://${hostname}:${port}${isDemo ? " (demo)" : isHub ? " (hub)" : ""}`,
    { meta: { port, tier: cfg.securityTier, profileId: cfg.profileId, demo: isDemo, hub: isHub } }
  );
  console.log(
    `\n  PaneDeck Universal Display Console${isDemo ? " [DEMO SIMULATOR]" : isHub ? " [HUB CONTROL PLANE]" : ""} listening on:`
  );
  console.log(`  • Bind:      http://${hostname}:${port}`);
  console.log(`  • Public:    ${isDemo ? `http://127.0.0.1:${port}` : cfg.publicHost}`);
  console.log(
    `  • Tier:      ${isDemo ? "demo-loopback (simulated 2-monitor + PBP)" : `${cfg.securityTier} (WebAuthn Passkeys + 60-bit QR Pair + CSRF + Step-Up)`}`
  );
  if (isHub) {
    const prim = resolveEffectivePrimaryRelay(cfg);
    console.log(`  • Primary:   ${prim.enabled && prim.url ? prim.url : "not configured"}`);
    console.log(`  • Peer:      ${cfg.peerRelay.enabled && cfg.peerRelay.windowsUrl ? cfg.peerRelay.windowsUrl : "not configured"}`);
  } else if (!isDemo) {
    console.log(`  • CLI:       panedeck open  |  panedeck pair  |  panedeck doctor  (or panedeck for TUI)`);
  }
  console.log("");

  const shutdown = async () => {
    if (draining) return;
    draining = true;
    pbpWatcher?.stop();
    kvm.stopGameLock?.();
    await Promise.resolve(shutdownRealtime?.());
    ddc.close?.();
    platform?.close?.();
    if (demoCfgPath) rmSync(demoCfgPath, { force: true });
    console.log("Draining PaneDeck backend...");
    await Bun.sleep(isDemo ? 150 : 1500);
    await app.stop();
    process.exit(0);
  };

  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

export type { App } from "./app";
