import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { resolveUserConfigDir } from "./config-types";

export function atomicWriteJson0600(filePath: string, data: unknown): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // ignore on non-POSIX filesystems
  }
  renameSync(tmp, filePath);
}

export function atomicWriteText0600(filePath: string, content: string): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // ignore
  }
  renameSync(tmp, filePath);
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export function safeStringEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length === 0 || ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

export function normalizeIp(raw: string | null | undefined): string {
  if (!raw) return "";
  let s = raw.trim().toLowerCase();
  if (s.startsWith("[")) {
    const end = s.indexOf("]");
    if (end > 0) s = s.slice(1, end);
  } else if (s.includes(":") && s.split(":").length === 2) {
    // IPv4:port
    s = s.split(":")[0] ?? s;
  }
  if (s.startsWith("::ffff:")) {
    s = s.slice(7);
  }
  return s;
}

export function isLoopbackIp(ip: string): boolean {
  const n = normalizeIp(ip);
  return n === "127.0.0.1" || n === "::1" || n === "localhost" || n.startsWith("127.");
}

/**
 * Strictly checks whether an IP address is a genuine private LAN / VPN IP
 * (RFC1918, RFC6598 100.64.0.0/10, or IPv6 ULA/link-local).
 * Excludes loopback and public/test-net addresses to keep auto-unlock fail-closed.
 */
export function isPrivateLanIp(ip: string): boolean {
  const n = normalizeIp(ip);
  if (!n || isLoopbackIp(n)) return false;

  const parts = n.split(".");
  if (parts.length === 4) {
    const octets = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
    if (octets.some((v) => v < 0 || v > 255)) return false;
    const [a, b] = octets as [number, number, number, number];
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10
    return false;
  }

  if (n.includes(":")) {
    const clean = n.split("%")[0] ?? n;
    return clean.startsWith("fc") || clean.startsWith("fd") || clean.startsWith("fe80:");
  }
  return false;
}

/**
 * Strictly extracts a single cookie value. If duplicate cookies with the same
 * name are sent (cookie shadowing / subdomain tossing), returns null.
 */
export function parseStrictCookie(cookieHeader: string | null, targetName: string): string | null {
  if (!cookieHeader) return null;
  let found: string | null = null;
  let count = 0;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    if (k !== targetName) continue;
    count++;
    if (count > 1) return null;
    const rawVal = part.slice(eq + 1).trim();
    try {
      found = decodeURIComponent(rawVal);
    } catch {
      found = rawVal;
    }
  }
  return count === 1 ? found : null;
}

export function hasAnyCookieNamed(cookieHeader: string | null, targetName: string): boolean {
  if (!cookieHeader) return false;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() === targetName) return true;
  }
  return false;
}

export function summarizeDeviceLabel(userAgent: string | null): string {
  const ua = (userAgent ?? "").trim();
  if (!ua) return "Unknown Device";
  let os = "Device";
  if (/iPhone/i.test(ua)) os = "iPhone";
  else if (/iPad/i.test(ua)) os = "iPad";
  else if (/Macintosh|Mac OS X/i.test(ua)) os = "Mac";
  else if (/Windows NT/i.test(ua)) os = "Windows";
  else if (/Android/i.test(ua)) os = "Android";
  else if (/Linux/i.test(ua)) os = "Linux";

  let browser = "";
  if (/Edg\//i.test(ua)) browser = "Edge";
  else if (/Chrome\//i.test(ua) && !/Edg\//i.test(ua)) browser = "Chrome";
  else if (/Firefox\//i.test(ua)) browser = "Firefox";
  else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) browser = "Safari";
  else if (/Bun|curl/i.test(ua)) browser = "CLI";

  return browser ? `${os} · ${browser}` : os;
}

export function getDefaultAuthDirs() {
  const configOverride = process.env.PANEDECK_CONFIG_DIR?.trim();
  const stateOverride = process.env.PANEDECK_STATE_DIR?.trim() || configOverride;
  const xdgState = process.env.XDG_STATE_HOME?.trim() || join(homedir(), ".local", "state");
  return {
    configDir: resolveUserConfigDir(),
    stateDir: stateOverride || join(xdgState, "panedeck"),
  };
}

export function formatPairCode(raw12: string): string {
  const clean = raw12.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (clean.length === 12) {
    return `${clean.slice(0, 4)}-${clean.slice(4, 8)}-${clean.slice(8, 12)}`;
  }
  return clean;
}

export function resolveRequestHostname(request: Request): string {
  const hostHdr = (request.headers.get("host") ?? "").trim().toLowerCase();
  if (hostHdr) {
    if (hostHdr.startsWith("[")) {
      const end = hostHdr.indexOf("]");
      return end > 0 ? hostHdr.slice(1, end) : hostHdr;
    }
    return hostHdr.split(":")[0] ?? hostHdr;
  }
  try {
    return new URL(request.url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

export function resolveRpContext(
  request: Request,
  configuredPublicOrigin: string,
  secure: boolean
): { rpID: string; expectedOrigins: string[] } {
  const hostHdr = (request.headers.get("host") ?? "").trim().toLowerCase();
  const reqHost = resolveRequestHostname(request);

  let pubUrl: URL | null = null;
  try {
    pubUrl = new URL(configuredPublicOrigin);
  } catch {
    pubUrl = null;
  }
  const pubHost = pubUrl?.hostname.toLowerCase() ?? "";
  const pubIsLocalOrPrivate = !pubHost || isLoopbackIp(pubHost) || isPrivateLanIp(pubHost);
  if (
    pubUrl &&
    (reqHost === pubHost || (secure && pubUrl.protocol === "https:" && !pubIsLocalOrPrivate))
  ) {
    return {
      rpID: pubHost,
      expectedOrigins: [pubUrl.origin],
    };
  }
  const reqUrl = new URL(request.url);
  const effectiveHost = reqHost || reqUrl.hostname.toLowerCase();
  const scheme = secure ? "https" : "http";
  const origin = `${scheme}://${hostHdr || reqUrl.host}`;
  const includePubOrigin =
    Boolean(pubUrl) && pubUrl!.origin !== origin && (!secure || pubUrl!.protocol === "https:");
  return {
    rpID: effectiveHost,
    expectedOrigins: includePubOrigin ? [origin, pubUrl!.origin] : [origin],
  };
}
