import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogCategory =
  | "mode"
  | "ddc"
  | "usb"
  | "kvm"
  | "audio"
  | "pbp-watcher"
  | "relay"
  | "power"
  | "remote"
  | "http"
  | "system";

export interface LogEntry {
  id: string;
  ts: string;
  level: LogLevel;
  category: LogCategory;
  action: string;
  ok: boolean;
  durationMs?: number;
  message: string;
  meta?: Record<string, unknown>;
}

export interface LogStats {
  totalBuffered: number;
  errorCount: number;
  warnCount: number;
  avgModeSwitchMs: number | null;
  p50ModeSwitchMs: number | null;
  p95ModeSwitchMs: number | null;
  p50Phase2SyncMs: number | null;
  p95Phase2SyncMs: number | null;
  avgStateFetchMs: number | null;
  p50StateFetchMs: number | null;
  p95StateFetchMs: number | null;
  lastErrorAt: string | null;
  latestEntryId?: string | null;
  logFilePath: string;
  fileBytes: number;
  maxFileBytes: number;
  maxRotatedFiles: number;
}

export interface LogQuery {
  level?: LogLevel;
  category?: LogCategory;
  search?: string;
  limit?: number;
}

function computePercentile(values: number[], pct: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((pct / 100) * sorted.length);
  const idx = Math.max(0, Math.min(sorted.length - 1, rank - 1));
  return Math.round(sorted[idx]!);
}

const DEFAULT_MAX_LOG_BYTES = 5 * 1024 * 1024; // 5 MB per active file
const DEFAULT_MAX_ROTATED_FILES = 2; // Keep up to 2 rotated archives (15 MB hard ceiling)
const RING_LIMIT = 300;
const STATE_LATENCY_WINDOW = 60;
const SENSITIVE_KEY_RE =
  /token|secret|password|cookie|authorization|credential|passphrase|apikey|api_key|privatekey|private_key|sessionid|session_id|jwt|ticket|clipboard|sdp|icepwd|ice_pwd|turnsecret|turn_secret|hmac/i;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi;

export function getDefaultSystemLogPath(): string {
  const fromEnv = process.env.PANEDECK_LOG_PATH?.trim();
  if (fromEnv) return fromEnv;
  const stateDir = process.env.PANEDECK_STATE_DIR?.trim() || process.env.PANEDECK_CONFIG_DIR?.trim();
  if (stateDir) return join(stateDir, "events.jsonl");
  return join(homedir(), ".local", "state", "panedeck", "events.jsonl");
}

function sanitizeValue(val: unknown, depth = 0): unknown {
  if (depth > 4) return "[truncated]";
  if (val === null || val === undefined) return val;
  if (typeof val === "boolean" || typeof val === "number") return val;
  if (typeof val === "string") {
    const cleaned = val.replace(BEARER_RE, "Bearer [redacted]");
    return cleaned.length > 480 ? cleaned.slice(0, 480) + "…" : cleaned;
  }
  if (Array.isArray(val)) {
    return val.slice(0, 24).map((item) => sanitizeValue(item, depth + 1));
  }
  if (typeof val === "object") {
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (count >= 32) break;
      count++;
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = "[redacted]";
      } else {
        out[k] = sanitizeValue(v, depth + 1);
      }
    }
    return out;
  }
  return String(val);
}

export class SystemLogger {
  private readonly filePath: string;
  private readonly maxFileBytes: number;
  private readonly maxRotatedFiles: number;
  private readonly ring: LogEntry[] = [];
  private readonly stateLatencies: number[] = [];
  private readonly listeners = new Set<(entry: LogEntry) => void>();
  private readonly mirrorStdout: boolean;
  private seq = 0;

  constructor(opts?: {
    filePath?: string;
    mirrorStdout?: boolean;
    maxFileBytes?: number;
    maxRotatedFiles?: number;
  }) {
    this.filePath = opts?.filePath !== undefined ? opts.filePath : getDefaultSystemLogPath();
    this.maxFileBytes =
      opts?.maxFileBytes && opts.maxFileBytes >= 1024 ? opts.maxFileBytes : DEFAULT_MAX_LOG_BYTES;
    this.maxRotatedFiles =
      opts?.maxRotatedFiles !== undefined && opts.maxRotatedFiles >= 1
        ? Math.min(opts.maxRotatedFiles, 5)
        : DEFAULT_MAX_ROTATED_FILES;
    this.mirrorStdout =
      opts?.mirrorStdout ?? process.env.PANEDECK_LOG_STDOUT === "1";
    this.loadTail();
  }

  private rotatedPath(index: number): string {
    const base = this.filePath.endsWith(".jsonl")
      ? this.filePath.slice(0, -".jsonl".length)
      : this.filePath;
    return `${base}.${index}.jsonl`;
  }

  private loadTail(): void {
    try {
      if (!this.filePath) return;
      const lines: string[] = [];
      for (let i = this.maxRotatedFiles; i >= 1; i--) {
        const rotated = this.rotatedPath(i);
        if (!existsSync(rotated)) continue;
        try {
          const raw = readFileSync(rotated, "utf8");
          if (raw.trim()) {
            lines.push(...raw.trim().split("\n").filter(Boolean));
          }
        } catch {
          // ignore unreadable rotated archive
        }
      }
      if (existsSync(this.filePath)) {
        const raw = readFileSync(this.filePath, "utf8");
        if (raw.trim()) {
          lines.push(...raw.trim().split("\n").filter(Boolean));
        }
      }
      for (const line of lines.slice(-RING_LIMIT)) {
        try {
          const parsed = JSON.parse(line) as LogEntry;
          if (
            parsed &&
            typeof parsed.ts === "string" &&
            typeof parsed.action === "string" &&
            typeof parsed.category === "string"
          ) {
            this.ring.push({
              ...parsed,
              id: parsed.id || `boot-${++this.seq}`,
            });
          }
        } catch {
          // skip malformed line
        }
      }
    } catch {
      // non-fatal on startup
    }
  }

  private rotateIfNeeded(): void {
    if (!this.filePath || !existsSync(this.filePath)) return;
    const st = statSync(this.filePath);
    if (st.size < this.maxFileBytes) return;

    const oldest = this.rotatedPath(this.maxRotatedFiles);
    if (existsSync(oldest)) {
      rmSync(oldest, { force: true });
    }
    for (let i = this.maxRotatedFiles - 1; i >= 1; i--) {
      const src = this.rotatedPath(i);
      const dst = this.rotatedPath(i + 1);
      if (existsSync(src)) {
        renameSync(src, dst);
      }
    }
    renameSync(this.filePath, this.rotatedPath(1));
  }

  /**
   * Tracks recent `/api/state` latencies in memory so `stats().avgStateFetchMs`
   * reflects real polling speed without spamming disk logs on fast polls.
   */
  observeStateFetch(durationMs: number): void {
    if (!Number.isFinite(durationMs) || durationMs < 0) return;
    this.stateLatencies.push(Math.round(durationMs));
    if (this.stateLatencies.length > STATE_LATENCY_WINDOW) {
      this.stateLatencies.splice(0, this.stateLatencies.length - STATE_LATENCY_WINDOW);
    }
  }

  subscribe(fn: (entry: LogEntry) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  record(entry: Omit<LogEntry, "id" | "ts">): LogEntry {
    const sanitizedMeta =
      entry.meta && typeof entry.meta === "object"
        ? (sanitizeValue(entry.meta) as Record<string, unknown>)
        : undefined;
    const full: LogEntry = {
      id: `${Date.now().toString(36)}-${(++this.seq).toString(36)}`,
      ts: new Date().toISOString(),
      level: entry.level,
      category: entry.category,
      action: entry.action,
      ok: entry.ok,
      ...(typeof entry.durationMs === "number" && Number.isFinite(entry.durationMs)
        ? { durationMs: Math.max(0, Math.round(entry.durationMs)) }
        : {}),
      message: String(sanitizeValue(entry.message)),
      ...(sanitizedMeta && Object.keys(sanitizedMeta).length > 0 ? { meta: sanitizedMeta } : {}),
    };

    this.ring.push(full);
    if (this.ring.length > RING_LIMIT) {
      this.ring.splice(0, this.ring.length - RING_LIMIT);
    }

    if (this.mirrorStdout) {
      const dur = full.durationMs !== undefined ? ` (${full.durationMs}ms)` : "";
      const line = `[panedeck:${full.level.toUpperCase()}] [${full.category}] ${full.action}${dur}: ${full.message}`;
      if (full.level === "error") console.error(line);
      else console.log(line);
    }

    if (this.filePath) {
      try {
        mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
        this.rotateIfNeeded();
        appendFileSync(this.filePath, JSON.stringify(full) + "\n", {
          encoding: "utf8",
          mode: 0o600,
        });
      } catch {
        // never crash hardware control on disk write error
      }
    }

    for (const listener of this.listeners) {
      try {
        listener(full);
      } catch {
        // ignore listener failure
      }
    }

    return full;
  }

  info(
    category: LogCategory,
    action: string,
    message: string,
    opts?: { ok?: boolean; durationMs?: number; meta?: Record<string, unknown> }
  ): LogEntry {
    return this.record({
      level: "info",
      category,
      action,
      ok: opts?.ok ?? true,
      durationMs: opts?.durationMs,
      message,
      meta: opts?.meta,
    });
  }

  warn(
    category: LogCategory,
    action: string,
    message: string,
    opts?: { ok?: boolean; durationMs?: number; meta?: Record<string, unknown> }
  ): LogEntry {
    return this.record({
      level: "warn",
      category,
      action,
      ok: opts?.ok ?? false,
      durationMs: opts?.durationMs,
      message,
      meta: opts?.meta,
    });
  }

  error(
    category: LogCategory,
    action: string,
    message: string,
    opts?: { ok?: boolean; durationMs?: number; meta?: Record<string, unknown> }
  ): LogEntry {
    return this.record({
      level: "error",
      category,
      action,
      ok: opts?.ok ?? false,
      durationMs: opts?.durationMs,
      message,
      meta: opts?.meta,
    });
  }

  recent(query: LogQuery = {}): LogEntry[] {
    const limit = Math.max(1, Math.min(query.limit ?? 100, RING_LIMIT));
    const needle = query.search?.trim().toLowerCase() ?? "";
    const filtered = this.ring.filter((entry) => {
      if (query.level && entry.level !== query.level) return false;
      if (query.category && entry.category !== query.category) return false;
      if (needle) {
        const hay =
          `${entry.action} ${entry.category} ${entry.level} ${entry.message}` +
          (entry.meta ? ` ${JSON.stringify(entry.meta)}` : "");
        if (!hay.toLowerCase().includes(needle)) return false;
      }
      return true;
    });
    return filtered.slice(-limit).reverse();
  }

  stats(): LogStats {
    let errorCount = 0;
    let warnCount = 0;
    const modeLatencies: number[] = [];
    const phase2Latencies: number[] = [];
    const loggedStateLatencies: number[] = [];
    let lastErrorAt: string | null = null;

    for (const entry of this.ring) {
      if (entry.level === "error") {
        errorCount++;
        lastErrorAt = entry.ts;
      } else if (entry.level === "warn") {
        warnCount++;
      }
      if (entry.action === "mode.switch" && typeof entry.durationMs === "number") {
        modeLatencies.push(entry.durationMs);
      }
      if (entry.action === "mode.sync" && typeof entry.durationMs === "number") {
        phase2Latencies.push(entry.durationMs);
      }
      if (
        (entry.action === "state.fetch" || entry.action === "state.slow") &&
        typeof entry.durationMs === "number"
      ) {
        loggedStateLatencies.push(entry.durationMs);
      }
    }

    let fileBytes = 0;
    if (this.filePath) {
      const paths = [this.filePath];
      for (let i = 1; i <= this.maxRotatedFiles; i++) {
        paths.push(this.rotatedPath(i));
      }
      for (const p of paths) {
        if (!existsSync(p)) continue;
        try {
          fileBytes += statSync(p).size;
        } catch {
          // ignore unreadable archive
        }
      }
    }

    const effectiveStateLatencies =
      this.stateLatencies.length > 0 ? this.stateLatencies : loggedStateLatencies;

    const avg = (arr: number[]): number | null =>
      arr.length > 0 ? Math.round(arr.reduce((acc, v) => acc + v, 0) / arr.length) : null;

    return {
      totalBuffered: this.ring.length,
      errorCount,
      warnCount,
      avgModeSwitchMs: avg(modeLatencies),
      p50ModeSwitchMs: computePercentile(modeLatencies, 50),
      p95ModeSwitchMs: computePercentile(modeLatencies, 95),
      p50Phase2SyncMs: computePercentile(phase2Latencies, 50),
      p95Phase2SyncMs: computePercentile(phase2Latencies, 95),
      avgStateFetchMs: avg(effectiveStateLatencies),
      p50StateFetchMs: computePercentile(effectiveStateLatencies, 50),
      p95StateFetchMs: computePercentile(effectiveStateLatencies, 95),
      lastErrorAt,
      latestEntryId: this.ring.length > 0 ? this.ring[this.ring.length - 1]!.id : null,
      logFilePath: this.filePath,
      fileBytes,
      maxFileBytes: this.maxFileBytes,
      maxRotatedFiles: this.maxRotatedFiles,
    };
  }

  exportNdjson(): string {
    if (this.filePath) {
      const parts: string[] = [];
      for (let i = this.maxRotatedFiles; i >= 1; i--) {
        const rotated = this.rotatedPath(i);
        if (!existsSync(rotated)) continue;
        try {
          const chunk = readFileSync(rotated, "utf8");
          if (chunk.length > 0) {
            parts.push(chunk.endsWith("\n") ? chunk : chunk + "\n");
          }
        } catch {
          // ignore unreadable rotated archive
        }
      }
      if (existsSync(this.filePath)) {
        try {
          const active = readFileSync(this.filePath, "utf8");
          if (active.length > 0) {
            parts.push(active.endsWith("\n") ? active : active + "\n");
          }
        } catch {
          // ignore unreadable active file
        }
      }
      if (parts.length > 0) {
        return parts.join("");
      }
    }
    return this.ring.map((e) => JSON.stringify(e)).join("\n") + (this.ring.length ? "\n" : "");
  }

  clear(): void {
    this.ring.length = 0;
    this.stateLatencies.length = 0;
    if (!this.filePath) return;
    try {
      mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
      writeFileSync(this.filePath, "", { encoding: "utf8", mode: 0o600 });
      for (let i = 1; i <= this.maxRotatedFiles; i++) {
        const rotated = this.rotatedPath(i);
        if (existsSync(rotated)) {
          rmSync(rotated, { force: true });
        }
      }
    } catch {
      // non-fatal
    }
  }
}
