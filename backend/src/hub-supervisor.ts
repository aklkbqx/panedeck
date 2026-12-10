import { join } from "node:path";
import { loadOrInitGatewayToken } from "./remote/providers/shared";

const DEFAULT_GATEWAY_PORT = 3860;
const GATEWAY_HEALTH_TIMEOUT_MS = 3_000;
const GATEWAY_HEALTH_POLL_MS = 100;
const MAX_RESTARTS_PER_MIN = 5;
const RESTART_WINDOW_MS = 60_000;

function readPortArg(flag = "--gateway-port"): number | null {
  const idx = process.argv.indexOf(flag);
  const raw = idx >= 0 ? process.argv[idx + 1] : undefined;
  if (!raw) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed > 0 && parsed < 65536 ? parsed : null;
}

function shouldManageGateway(): boolean {
  const explicitFlag = process.env.PANEDECK_MANAGED_GATEWAY?.trim();
  if (explicitFlag === "0") return false;
  const customGwUrl = process.env.PANEDECK_REMOTE_GATEWAY_URL?.trim();
  if (customGwUrl) return false;
  return true;
}

async function waitForGatewayReady(port: number, token: string): Promise<boolean> {
  const deadline = Date.now() + GATEWAY_HEALTH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, {
        method: "GET",
        headers: { "X-Gateway-Token": token },
        redirect: "error",
        signal: AbortSignal.timeout(400),
      });
      if (res.ok) return true;
    } catch {
      // gateway still starting
    }
    await Bun.sleep(GATEWAY_HEALTH_POLL_MS);
  }
  return false;
}

function terminateChild(proc: ReturnType<typeof Bun.spawn> | null, signal: NodeJS.Signals = "SIGTERM"): void {
  if (!proc) return;
  try {
    proc.kill(signal);
  } catch {
    // process already exited
  }
}

async function main(): Promise<void> {
  const indexEntry = join(import.meta.dir, "index.ts");
  const hubPort = readPortArg("--port");
  const hubArgs = [
    process.execPath,
    "run",
    indexEntry,
    "--hub",
    ...(hubPort ? ["--port", String(hubPort)] : []),
  ];

  if (!shouldManageGateway()) {
    const hubProc = Bun.spawn(hubArgs, {
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
      env: process.env,
    });
    const forward = (sig: NodeJS.Signals) => terminateChild(hubProc, sig);
    process.on("SIGTERM", () => forward("SIGTERM"));
    process.on("SIGINT", () => forward("SIGINT"));
    const code = await hubProc.exited;
    process.exit(code);
  }

  const gwPort =
    readPortArg() ??
    (Number.parseInt(process.env.PANEDECK_GATEWAY_PORT ?? "", 10) || DEFAULT_GATEWAY_PORT);
  const gwToken = loadOrInitGatewayToken({ createIfMissing: true });
  const gwUrl = `http://127.0.0.1:${gwPort}`;

  let shuttingDown = false;
  const gwState: { proc: ReturnType<typeof Bun.spawn> | null } = { proc: null };
  let hubProc: ReturnType<typeof Bun.spawn> | null = null;
  const restartTimestamps: number[] = [];

  const spawnGateway = () => {
    const proc = Bun.spawn(
      [process.execPath, "run", indexEntry, "--gateway", "--port", String(gwPort)],
      {
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
        env: {
          ...process.env,
          HOST: "127.0.0.1",
          PANEDECK_GATEWAY_PORT: String(gwPort),
          PANEDECK_REMOTE_GATEWAY_TOKEN: gwToken,
        },
      }
    );
    gwState.proc = proc;
    void proc.exited.then(async (code) => {
      if (shuttingDown || gwState.proc !== proc) return;
      const now = Date.now();
      while (restartTimestamps.length > 0 && now - restartTimestamps[0]! > RESTART_WINDOW_MS) {
        restartTimestamps.shift();
      }
      if (restartTimestamps.length >= MAX_RESTARTS_PER_MIN) {
        console.error(
          `[hub-supervisor] Remote gateway exited (code=${code}); restart limit (${MAX_RESTARTS_PER_MIN}/min) reached`
        );
        return;
      }
      const attempt = restartTimestamps.length;
      restartTimestamps.push(now);
      const backoffMs = Math.min(8_000, 1_000 * 2 ** attempt);
      console.warn(
        `[hub-supervisor] Remote gateway exited unexpectedly (code=${code}); restarting in ${backoffMs}ms`
      );
      await Bun.sleep(backoffMs);
      if (!shuttingDown) {
        spawnGateway();
      }
    });
  };

  spawnGateway();
  const gwHealthy = await waitForGatewayReady(gwPort, gwToken);
  if (!gwHealthy) {
    console.warn(
      `[hub-supervisor] Remote gateway at ${gwUrl} did not report ready within ${GATEWAY_HEALTH_TIMEOUT_MS}ms; continuing Hub startup`
    );
  }

  hubProc = Bun.spawn(hubArgs, {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
    env: {
      ...process.env,
      PANEDECK_REMOTE_GATEWAY_URL: gwUrl,
      PANEDECK_REMOTE_GATEWAY_TOKEN: gwToken,
    },
  });

  const shutdown = async (sig: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    terminateChild(hubProc, sig);
    terminateChild(gwState.proc, sig);
    const waitAll = Promise.allSettled([
      hubProc ? hubProc.exited : Promise.resolve(0),
      gwState.proc ? gwState.proc.exited : Promise.resolve(0),
    ]);
    const timeout = Bun.sleep(5_000).then(() => {
      terminateChild(hubProc, "SIGKILL");
      terminateChild(gwState.proc, "SIGKILL");
    });
    await Promise.race([waitAll, timeout]);
    process.exit(0);
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  const hubExitCode = await hubProc.exited;
  shuttingDown = true;
  const activeGw = gwState.proc;
  terminateChild(activeGw, "SIGTERM");
  if (activeGw) {
    await Promise.race([activeGw.exited, Bun.sleep(3_000)]);
    terminateChild(activeGw, "SIGKILL");
  }
  process.exit(hubExitCode);
}

void main();
