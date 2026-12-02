import { existsSync } from "node:fs";
import { join } from "node:path";
import { BACKEND_ROOT } from "../config";

export const HW_WORKER_BIN = join(
  BACKEND_ROOT,
  "native",
  process.platform === "win32" ? "panedeck-hw-bin.exe" : "panedeck-hw-bin"
);

const LONG_RPC_CMDS = new Set(["scan", "caps", "safe-snapshot", "retrain-display"]);

interface PendingRpc {
  resolve: (v: Record<string, unknown>) => void;
}

export function resolveHwWorkerBin(explicitBin?: string | null): string | null {
  const target =
    explicitBin !== undefined
      ? explicitBin
      : process.env.PANEDECK_HW_BIN?.trim() || HW_WORKER_BIN;
  if (!target) return null;
  return existsSync(target) ? target : null;
}

function deliverRpcLine(line: string, inflight: Map<number, PendingRpc>): void {
  if (!line) return;
  try {
    const parsed = JSON.parse(line) as { id?: number; result?: Record<string, unknown> };
    if (typeof parsed.id !== "number") return;
    const entry = inflight.get(parsed.id);
    if (!entry) return;
    inflight.delete(parsed.id);
    entry.resolve(parsed.result ?? { ok: false, error: "empty_hw_result" });
  } catch {
    // Malformed stdout line from worker; ignore so subsequent RPC frames stay aligned.
  }
}

async function pumpWorkerStdout(
  stream: ReadableStream<Uint8Array>,
  inflight: Map<number, PendingRpc>,
  isStillCurrent: () => boolean,
  onExited: () => void
): Promise<void> {
  const decoder = new TextDecoder();
  let buf = "";
  try {
    for await (const chunk of stream) {
      if (!isStillCurrent()) break;
      buf += decoder.decode(chunk, { stream: true });
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        deliverRpcLine(buf.slice(0, nl).trim(), inflight);
        buf = buf.slice(nl + 1);
        nl = buf.indexOf("\n");
      }
    }
  } finally {
    if (isStillCurrent()) onExited();
  }
}

function killWorkerQuiet(target: ReturnType<typeof Bun.spawn> | null): void {
  if (!target) return;
  try {
    target.kill("SIGKILL");
  } catch {
    // Worker already exited.
  }
}

function failAllPending(inflight: Map<number, PendingRpc>, reason: string): void {
  for (const [id, pending] of inflight.entries()) {
    inflight.delete(id);
    pending.resolve({ ok: false, error: reason });
  }
}

function writeStdioRpc(proc: ReturnType<typeof Bun.spawn>, line: string): boolean {
  try {
    (proc.stdin as { write: (s: string) => void; flush?: () => void }).write(line);
    (proc.stdin as { flush?: () => void }).flush?.();
    return true;
  } catch {
    // Broken worker stdin pipe; caller recycles worker and returns write error.
    return false;
  }
}

/**
 * Persistent stdio JSON-RPC client for the Rust `panedeck-hw` daemon.
 * Uses `stderr: "ignore"`, per-process identity tracking (preventing close/respawn races),
 * and kills/recovers a wedged worker on RPC timeout.
 */
export function createPersistentHwClient(hwBin: string) {
  let proc: ReturnType<typeof Bun.spawn> | null = null;
  let nextId = 1;
  const inflight = new Map<number, PendingRpc>();

  const recycleProc = (target: ReturnType<typeof Bun.spawn> | null, failReason?: string) => {
    if (target && proc === target) proc = null;
    killWorkerQuiet(target);
    if (failReason) failAllPending(inflight, failReason);
  };

  const ensureSpawned = () => {
    if (proc && proc.exitCode === null) return true;
    proc = null;
    try {
      const spawned = Bun.spawn([hwBin, "stdio"], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
      proc = spawned;
      if (spawned.stdout && typeof spawned.stdout !== "number") {
        void pumpWorkerStdout(spawned.stdout, inflight, () => proc === spawned, () => {
          proc = null;
          failAllPending(inflight, "hw_worker_exited");
        });
      }
      return true;
    } catch {
      // Worker spawn failed; caller surfaces hw_worker_unavailable.
      proc = null;
      return false;
    }
  };

  const call = (args: string[]): Promise<Record<string, unknown>> => {
    if (!ensureSpawned() || !proc?.stdin || typeof proc.stdin === "number") {
      return Promise.resolve({ ok: false, error: "hw_worker_unavailable" });
    }
    const activeProc = proc;
    const id = nextId++;
    const line = JSON.stringify({ id, args }) + "\n";
    const timeoutMs = LONG_RPC_CMDS.has(args[0] ?? "") ? 30_000 : 10_000;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!inflight.delete(id)) return;
        if (proc === activeProc) recycleProc(activeProc, "hw_worker_timeout");
        resolve({ ok: false, error: "hw_worker_timeout" });
      }, timeoutMs);
      inflight.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
      });
      if (!writeStdioRpc(activeProc, line)) {
        clearTimeout(timer);
        inflight.delete(id);
        if (proc === activeProc) recycleProc(activeProc);
        resolve({ ok: false, error: "hw_worker_write_failed" });
      }
    });
  };

  const close = () => {
    const active = proc;
    proc = null;
    killWorkerQuiet(active);
    failAllPending(inflight, "hw_worker_closed");
  };

  return { call, close };
}

export async function runWorkerOneshot(
  args: string[],
  timeoutMs = 8_000
): Promise<Record<string, unknown>> {
  const bin = resolveHwWorkerBin();
  if (!bin) return { ok: false, error: "hw_worker_missing" };
  try {
    const proc = Bun.spawn([bin, ...args], { stdout: "pipe", stderr: "ignore" });
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // already exited
        }
        resolve(null);
      }, timeoutMs);
    });
    const readPromise = Promise.all([new Response(proc.stdout).text(), proc.exited]).then(
      ([text]) => text
    );
    const result = await Promise.race([readPromise, timeoutPromise]);
    if (timer) clearTimeout(timer);
    if (result === null) {
      void readPromise.catch(() => undefined);
      return { ok: false, error: "hw_oneshot_timeout" };
    }
    if (!result.trim()) return { ok: false, error: "empty_hw_output" };
    return JSON.parse(result.trim()) as Record<string, unknown>;
  } catch {
    return { ok: false, error: "hw_oneshot_failed" };
  }
}
