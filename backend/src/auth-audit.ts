import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type AuthAuditKind =
  | "host_wol"
  | "host_wol_cancel"
  | "host_power_lock"
  | "host_power_sleep"
  | "host_power_reboot"
  | "host_power_shutdown"
  | "host_detect_mac"
  | "config_hosts_update"
  | "remote_session_create"
  | "remote_session_takeover"
  | "remote_session_auth"
  | "remote_session_resume"
  | "remote_session_end"
  | "remote_session_idle_timeout"
  | "remote_session_revoked"
  | "remote_sessions_killed"
  | "remote_clipboard_sync"
  | "ssrf_blocked"
  | (string & {});

export interface AuthAuditEntry {
  ts: string;
  kind: AuthAuditKind;
  ok: boolean;
  clientIp: string;
  sidPrefix?: string;
  deviceLabel?: string;
  detail?: string;
}

const MAX_AUDIT_BYTES = 2 * 1024 * 1024;
const RING_LIMIT = 120;

export function getDefaultAuditLogPath(): string {
  return join(homedir(), ".local", "state", "panedeck", "audit.jsonl");
}

export class AuthAuditLog {
  private readonly filePath: string;
  private readonly ring: AuthAuditEntry[] = [];

  constructor(filePath?: string) {
    this.filePath = filePath ?? getDefaultAuditLogPath();
    this.loadTail();
  }

  private loadTail(): void {
    try {
      if (!this.filePath || !existsSync(this.filePath)) return;
      const raw = readFileSync(this.filePath, "utf8");
      const lines = raw.trim().split("\n").filter(Boolean);
      for (const line of lines.slice(-RING_LIMIT)) {
        try {
          const parsed = JSON.parse(line) as AuthAuditEntry;
          if (parsed && typeof parsed.ts === "string" && typeof parsed.kind === "string") {
            this.ring.push(parsed);
          }
        } catch {
          // skip malformed line
        }
      }
    } catch {
      // non-fatal
    }
  }

  record(entry: Omit<AuthAuditEntry, "ts">): void {
    const full: AuthAuditEntry = {
      ts: new Date().toISOString(),
      ...entry,
    };
    this.ring.push(full);
    if (this.ring.length > RING_LIMIT) {
      this.ring.splice(0, this.ring.length - RING_LIMIT);
    }
    if (!this.filePath) return;
    try {
      const dir = dirname(this.filePath);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (existsSync(this.filePath)) {
        const st = statSync(this.filePath);
        if (st.size > MAX_AUDIT_BYTES) {
          const kept = this.ring.map((e) => JSON.stringify(e)).join("\n") + "\n";
          writeFileSync(this.filePath, kept, { encoding: "utf8", mode: 0o600 });
          return;
        }
      }
      appendFileSync(this.filePath, JSON.stringify(full) + "\n", {
        encoding: "utf8",
        mode: 0o600,
      });
    } catch {
      // never fail an auth flow on audit disk write
    }
  }

  recent(limit = 40): AuthAuditEntry[] {
    const n = Math.max(1, Math.min(limit, RING_LIMIT));
    return this.ring.slice(-n).reverse();
  }
}
