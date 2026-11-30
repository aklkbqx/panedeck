import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "./app";
import { createAudioController } from "./audio";
import { createConfigStore } from "./config";
import { createNativeDdcRunner, inspectDisplaySummary } from "./ddc";
import { createDemoDeps } from "./demo";
import { createKvmController, createPbpWatcher } from "./kvm";
import { SystemLogger } from "./logger";

function readPortArg(): number | null {
  const idx = process.argv.indexOf("--port");
  if (idx >= 0 && process.argv[idx + 1]) {
    const p = Number.parseInt(process.argv[idx + 1]!, 10);
    if (Number.isInteger(p) && p > 0 && p < 65536) return p;
  }
  return null;
}

const isDemo = process.argv.includes("--demo") || process.env.PANEDECK_DEMO === "1";
const port = readPortArg() ?? Number(process.env.PORT ?? 3190);
const hostname = isDemo ? "127.0.0.1" : (process.env.HOST ?? "127.0.0.1");

let draining = false;
const demoCfgPath = isDemo ? join(tmpdir(), `panedeck-demo-${process.pid}.json`) : undefined;
if (isDemo) process.env.PANEDECK_HW_SIM = "1";

const store = createConfigStore(demoCfgPath);
const demo = isDemo ? createDemoDeps() : null;
const ddc = demo?.ddc ?? createNativeDdcRunner();
const kvm = demo?.kvm ?? createKvmController();
const audio = demo?.audio ?? createAudioController();
const logger = new SystemLogger(isDemo ? { filePath: "" } : undefined);

let syncPbpObserved: ((inPbp: boolean) => void) | null = null;
let beginPbpTransition: (() => void) | null = null;
let endPbpTransition: ((inPbp?: boolean) => void) | null = null;
let emitRealtimeStateChanged: ((reason: string) => void) | null = null;
let shutdownRealtime: (() => void) | null = null;

const app = createApp({
  port,
  configPath: demoCfgPath,
  authDisabled: isDemo,
  ddc,
  kvm,
  audio,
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
    shutdownRealtime = hooks.shutdownRealtime;
  },
});

const pbpWatcher = !isDemo
  ? createPbpWatcher({
      getSplitConfig: () => store.read().split,
      getAudioConfig: () => store.read().audio,
      getPeerRelayConfig: () => store.read().peerRelay,
      inspectDisplay: () => inspectDisplaySummary(ddc),
      kvm,
      audio,
      autoMirror: () => ddc.run(["mirror"]),
      onStateChanged: (reason) => emitRealtimeStateChanged?.(reason),
      logger,
      intervalMs: 4000,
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
logger.info("system", "server.start", `PaneDeck listening on http://${hostname}:${port}${isDemo ? " (demo)" : ""}`, {
  meta: { port, tier: cfg.securityTier, profileId: cfg.profileId, demo: isDemo },
});
console.log(
  `\n  PaneDeck Universal Display Console${isDemo ? " [DEMO SIMULATOR]" : ""} listening on:`
);
console.log(`  • Bind:      http://${hostname}:${port}`);
console.log(`  • Public:    ${isDemo ? `http://127.0.0.1:${port}` : cfg.publicHost}`);
console.log(`  • Tier:      ${isDemo ? "demo-loopback (simulated 2-monitor + PBP)" : `${cfg.securityTier} (WebAuthn Passkeys + 60-bit QR Pair + CSRF + Step-Up)`}`);
if (!isDemo) {
  console.log(`  • CLI:       panedeck open  |  panedeck pair  |  panedeck doctor  (or panedeck for TUI)`);
}
console.log("");

const shutdown = async () => {
  if (draining) return;
  draining = true;
  pbpWatcher?.stop();
  shutdownRealtime?.();
  ddc.close?.();
  if (demoCfgPath) rmSync(demoCfgPath, { force: true });
  console.log("Draining PaneDeck backend...");
  await Bun.sleep(isDemo ? 150 : 1500);
  await app.stop();
  process.exit(0);
};

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

export type { App } from "./app";
