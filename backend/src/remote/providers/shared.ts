import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteText0600, isLoopbackIp, normalizeIp } from "../../auth-net";
import { normalizeRelayTransportError } from "../../hosts/relay-error-normalize";
import {
  BLOCKED_WAKE_PROBE_PORTS,
  isAllowedPrivatePeerIpv4,
  normalizeAllowedPeerUrl,
  resolveUserConfigDir,
  sanitizeCertFingerprintSha256,
  sanitizeHostIp,
  type HostNode,
  type MonitorConfig,
} from "../../config";
import {
  DEFAULT_ICE_UDP_MAX,
  DEFAULT_ICE_UDP_MIN,
  HID_USAGE_MAX,
  HID_USAGE_MIN,
  MAX_CLIPBOARD_BYTES,
  MAX_COMBO_KEYS,
  MAX_TEXT_UTF8_BYTES,
  MAX_TOUCH_POINTS,
  REMOTE_FRAME,
} from "../types";

export interface ResolvedGatewayEndpoint {
  kind: "unix" | "http";
  baseUrl: string;
  unixSocketPath?: string;
}

export interface BinaryInputValidationResult {
  ok: boolean;
  opcode?: number;
  error?: string;
  holdsModifierOrButton?: boolean;
  isReleaseAll?: boolean;
  isRelease?: boolean;
  heldKey?: string;
}

export function getRemoteSecretsDir(): string {
  return join(resolveUserConfigDir(), "remote");
}

/**
 * Loads or initializes the 256-bit loopback Gateway IPC token (`0600` file, never in config.json).
 */
export function loadOrInitGatewayToken(opts?: {
  token?: string;
  tokenFilePath?: string;
  createIfMissing?: boolean;
}): string {
  const explicit =
    opts?.token?.trim() || process.env.PANEDECK_REMOTE_GATEWAY_TOKEN?.trim() || "";
  if (explicit) return explicit;
  const filePath =
    opts?.tokenFilePath?.trim() ||
    process.env.PANEDECK_REMOTE_GATEWAY_TOKEN_FILE?.trim() ||
    join(getRemoteSecretsDir(), "gateway.token");
  if (existsSync(filePath)) {
    try {
      const existing = readFileSync(filePath, "utf8").trim();
      if (existing.length >= 24) return existing;
    } catch {
      // fall through
    }
  }
  if (!opts?.createIfMissing) return "";
  const fresh = randomBytes(32).toString("hex");
  try {
    atomicWriteText0600(filePath, `${fresh}\n`);
  } catch {
    // non-fatal in read-only test sandboxes
  }
  return fresh;
}

/**
 * Reads an optional per-host sidecar/IP-KVM API secret strictly from `0600` remote secret store.
 */
export function readHostRemoteSecret(prefix: string, hostId: string): string {
  const cleanPrefix = prefix.replace(/[^a-z0-9_-]/gi, "");
  const cleanHost = hostId.replace(/[^a-z0-9_-]/gi, "");
  if (!cleanPrefix || !cleanHost) return "";
  const filePath = join(getRemoteSecretsDir(), `${cleanPrefix}-${cleanHost}.token`);
  if (!existsSync(filePath)) return "";
  try {
    return readFileSync(filePath, "utf8").trim();
  } catch {
    // Fail-closed: unreadable or vanished 0600 secret file falls back to empty token.
    return "";
  }
}

/**
 * Resolves the server-side Gateway IPC endpoint from environment/options.
 * Strictly permits loopback HTTP (`127.0.0.1`, `[::1]`, `localhost`) or `unix://` domain socket only.
 * Never accepts arbitrary public or LAN URLs to prevent SSRF & token exfiltration.
 */
export function resolveLoopbackGatewayEndpoint(
  rawUrl?: string
): ResolvedGatewayEndpoint | null {
  const candidate = (rawUrl ?? process.env.PANEDECK_REMOTE_GATEWAY_URL ?? "").trim();
  if (!candidate) return null;

  if (candidate.startsWith("unix://")) {
    const sockPath = candidate.slice("unix://".length).trim();
    if (!sockPath || !sockPath.startsWith("/") || sockPath.includes("..")) return null;
    return {
      kind: "unix",
      baseUrl: "http://localhost",
      unixSocketPath: sockPath,
    };
  }

  try {
    const u = new URL(candidate);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    const host = normalizeIp(u.hostname);
    if (!isLoopbackIp(host)) return null;
    return {
      kind: "http",
      baseUrl: u.origin,
    };
  } catch {
    // Fail-closed: malformed gateway URL is rejected rather than throwing.
    return null;
  }
}

/**
 * Returns the bounded WebRTC Media Gateway bind IP & UDP port range for Coturn `allowed-peer-ip` lock-down.
 */
export function resolveMediaGatewayNetworkConfig(): {
  mediaBindIp: string | null;
  udpMinPort: number;
  udpMaxPort: number;
} {
  const rawIp = process.env.PANEDECK_MEDIA_GATEWAY_IP?.trim() ?? "";
  const mediaBindIp = rawIp && isAllowedPrivatePeerIpv4(rawIp) ? rawIp : null;

  const parsePort = (raw: string | undefined, fallback: number): number => {
    if (!raw) return fallback;
    const n = Number.parseInt(raw.trim(), 10);
    return Number.isInteger(n) && n >= 1024 && n <= 65535 ? n : fallback;
  };
  let udpMinPort = parsePort(process.env.PANEDECK_ICE_UDP_MIN, DEFAULT_ICE_UDP_MIN);
  let udpMaxPort = parsePort(process.env.PANEDECK_ICE_UDP_MAX, DEFAULT_ICE_UDP_MAX);
  if (udpMaxPort < udpMinPort) {
    udpMinPort = DEFAULT_ICE_UDP_MIN;
    udpMaxPort = DEFAULT_ICE_UDP_MAX;
  }
  return { mediaBindIp, udpMinPort, udpMaxPort };
}

function resolveRawPeerOrRelayUrl(host: HostNode, config?: MonitorConfig): string {
  const direct = host.peerUrl?.trim() ?? "";
  if (direct) return direct;
  if (!config) return "";
  if (host.role === "primary") {
    if (config.primaryRelay?.enabled && config.primaryRelay.url?.trim()) {
      return config.primaryRelay.url.trim();
    }
    return process.env.PANEDECK_PRIMARY_RELAY_URL?.trim() ?? "";
  }
  if (config.peerRelay?.enabled && config.peerRelay.windowsUrl?.trim()) {
    return config.peerRelay.windowsUrl.trim();
  }
  return "";
}

/**
 * Validates that a target workstation address is a private LAN / Tailscale IPv4 or non-localhost `.local` host.
 * Rejects loopback (`127/8`, `localhost`, `::1`), link-local (`169.254/16`), multicast (`224/4`), and public IPs.
 * Falls back to configured `primaryRelay` / `peerRelay` URLs when `host.ip` & `host.peerUrl` are unset and `config` is provided.
 */
export function resolveValidatedTargetHost(host: HostNode, config?: MonitorConfig): string | null {
  if (host.ip) {
    const valid = sanitizeHostIp(host.ip);
    if (valid) return valid;
  }
  const rawUrl = resolveRawPeerOrRelayUrl(host, config);
  if (rawUrl) {
    const normalized = normalizeAllowedPeerUrl(rawUrl);
    if (normalized) {
      try {
        const u = new URL(normalized);
        const valid = sanitizeHostIp(u.hostname);
        if (valid) return valid;
      } catch {
        // Fail-closed: unparseable peer/relay URL cannot resolve a valid LAN target host.
        return null;
      }
    }
  }
  return null;
}

/**
 * Resolves a validated private-LAN agent origin (`http://` or `https://`) excluding loopback/link-local/public IPs.
 * Falls back to configured `primaryRelay` / `peerRelay` URLs when `host.peerUrl` is unset and `config` is provided.
 */
export function resolveValidatedAgentOrigin(host: HostNode, config?: MonitorConfig): string | null {
  const rawUrl = resolveRawPeerOrRelayUrl(host, config);
  if (!rawUrl) return null;
  const normalized = normalizeAllowedPeerUrl(rawUrl);
  if (!normalized) return null;
  try {
    const u = new URL(normalized);
    if (!sanitizeHostIp(u.hostname)) return null;
    if (u.port) {
      const p = Number.parseInt(u.port, 10);
      if (BLOCKED_WAKE_PROBE_PORTS.has(p)) return null;
    }
    return u.origin;
  } catch {
    // Fail-closed: unparseable peerUrl is rejected to prevent SSRF.
    return null;
  }
}

export function validateRemoteStreamPort(port: number | undefined, fallback: number): number | null {
  const effective = port ?? fallback;
  if (!Number.isInteger(effective) || effective < 1 || effective > 65535) return null;
  if (BLOCKED_WAKE_PROBE_PORTS.has(effective)) return null;
  return effective;
}

export function normalizeCertPin(raw: string | undefined): string | undefined {
  return sanitizeCertFingerprintSha256(raw);
}

/**
 * Executes an authenticated request to a loopback/UDS sidecar with `redirect: "error"` and strict timeout.
 */
export async function gatewayFetch<T = Record<string, unknown>>(
  endpoint: ResolvedGatewayEndpoint,
  token: string,
  path: string,
  opts: {
    method?: "GET" | "POST" | "DELETE";
    body?: unknown;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
  } = {}
): Promise<{ ok: boolean; status: number; data?: T; error?: string }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 2_500);
  const headers: Record<string, string> = {};
  if (token) headers["X-Gateway-Token"] = token;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";

  const init: RequestInit & { unix?: string } = {
    method: opts.method ?? "GET",
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    redirect: "error",
    signal: ctrl.signal,
  };
  if (endpoint.kind === "unix" && endpoint.unixSocketPath) {
    init.unix = endpoint.unixSocketPath;
  }

  try {
    const res = await (opts.fetchImpl ?? fetch)(`${endpoint.baseUrl}${path}`, init);
    const text = await res.text();
    let parsed: unknown = {};
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { ok: false, error: "invalid_gateway_json" };
    }
    const obj = (parsed && typeof parsed === "object" ? parsed : {}) as Record<string, unknown>;
    const ok = res.ok && obj.ok !== false;
    return {
      ok,
      status: res.status,
      data: parsed as T,
      error: ok ? undefined : String(obj.error ?? `gateway_http_${res.status}`),
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: normalizeRelayTransportError(err, "gateway_unreachable"),
    };
  } finally {
    clearTimeout(timer);
  }
}

function validateTextUtf8Frame(buf: Uint8Array, view: DataView): BinaryInputValidationResult {
  if (buf.byteLength < 3) return { ok: false, opcode: REMOTE_FRAME.TEXT_UTF8, error: "invalid_text_len" };
  const byteLen = view.getUint16(1, true);
  if (byteLen === 0 || byteLen > MAX_TEXT_UTF8_BYTES) {
    return { ok: false, opcode: REMOTE_FRAME.TEXT_UTF8, error: "text_utf8_length_exceeded" };
  }
  if (buf.byteLength !== 3 + byteLen) {
    return { ok: false, opcode: REMOTE_FRAME.TEXT_UTF8, error: "text_utf8_size_mismatch" };
  }
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(3, 3 + byteLen));
  } catch {
    return { ok: false, opcode: REMOTE_FRAME.TEXT_UTF8, error: "invalid_utf8_text" };
  }
  for (let i = 0; i < decoded.length; i++) {
    const ch = decoded.charCodeAt(i);
    if ((ch < 0x20 && ch !== 0x09 && ch !== 0x0a && ch !== 0x0d) || ch === 0x7f) {
      return { ok: false, opcode: REMOTE_FRAME.TEXT_UTF8, error: "forbidden_control_char" };
    }
  }
  return { ok: true, opcode: REMOTE_FRAME.TEXT_UTF8 };
}

function validateComboFrame(buf: Uint8Array, view: DataView): BinaryInputValidationResult {
  if (buf.byteLength < 4) return { ok: false, opcode: REMOTE_FRAME.COMBO, error: "invalid_combo_len" };
  const count = buf[1]!;
  if (count < 1 || count > MAX_COMBO_KEYS) {
    return { ok: false, opcode: REMOTE_FRAME.COMBO, error: "combo_key_count_exceeded" };
  }
  if (buf.byteLength !== 2 + count * 2) {
    return { ok: false, opcode: REMOTE_FRAME.COMBO, error: "combo_size_mismatch" };
  }
  for (let i = 0; i < count; i++) {
    const hid = view.getUint16(2 + i * 2, true);
    if (hid < HID_USAGE_MIN || hid > HID_USAGE_MAX) {
      return { ok: false, opcode: REMOTE_FRAME.COMBO, error: "combo_hid_out_of_range" };
    }
  }
  return { ok: true, opcode: REMOTE_FRAME.COMBO };
}

function validateTouchFrame(buf: Uint8Array): BinaryInputValidationResult {
  if (buf.byteLength < 4) return { ok: false, opcode: REMOTE_FRAME.TOUCH, error: "invalid_touch_len" };
  const count = buf[3]!;
  if (count < 1 || count > MAX_TOUCH_POINTS) {
    return { ok: false, opcode: REMOTE_FRAME.TOUCH, error: "invalid_touch_count" };
  }
  return buf.byteLength === 4 + count * 10
    ? { ok: true, opcode: REMOTE_FRAME.TOUCH }
    : { ok: false, opcode: REMOTE_FRAME.TOUCH, error: "invalid_touch_payload_len" };
}

/**
 * Strictly validates compact little-endian binary input frames (`0x01..0x14`) per `#9` & `#12`.
 */
export function validateBinaryInputFrame(buf: Uint8Array): BinaryInputValidationResult {
  if (buf.byteLength < 1) return { ok: false, error: "empty_input_frame" };
  const opcode = buf[0]!;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

  switch (opcode) {
    case REMOTE_FRAME.MOUSE_REL:
      return buf.byteLength === 9 ? { ok: true, opcode } : { ok: false, opcode, error: "invalid_mouse_rel_len" };
    case REMOTE_FRAME.MOUSE_ABS:
      return buf.byteLength === 11 ? { ok: true, opcode } : { ok: false, opcode, error: "invalid_mouse_abs_len" };
    case REMOTE_FRAME.WHEEL:
      return buf.byteLength === 9 ? { ok: true, opcode } : { ok: false, opcode, error: "invalid_wheel_len" };
    case REMOTE_FRAME.TOUCH:
      return validateTouchFrame(buf);
    case REMOTE_FRAME.MOUSE_BTN: {
      if (buf.byteLength !== 5) return { ok: false, opcode, error: "invalid_mouse_btn_len" };
      const btn = buf[1]!;
      const down = buf[2]!;
      if (btn < 1 || btn > 5) return { ok: false, opcode, error: "invalid_mouse_button" };
      if (down !== 0 && down !== 1) return { ok: false, opcode, error: "invalid_button_state" };
      return {
        ok: true,
        opcode,
        holdsModifierOrButton: down === 1,
        isRelease: down === 0,
        heldKey: `btn:${btn}`,
      };
    }
    case REMOTE_FRAME.KEY: {
      if (buf.byteLength !== 7) return { ok: false, opcode, error: "invalid_key_len" };
      const hid = view.getUint16(1, true);
      const down = buf[3]!;
      if (hid < HID_USAGE_MIN || hid > HID_USAGE_MAX) return { ok: false, opcode, error: "hid_usage_out_of_range" };
      if (down !== 0 && down !== 1) return { ok: false, opcode, error: "invalid_key_state" };
      return {
        ok: true,
        opcode,
        holdsModifierOrButton: down === 1,
        isRelease: down === 0,
        heldKey: `key:${hid}`,
      };
    }
    case REMOTE_FRAME.TEXT_UTF8:
      return validateTextUtf8Frame(buf, view);
    case REMOTE_FRAME.COMBO:
      return validateComboFrame(buf, view);
    case REMOTE_FRAME.RELEASE_ALL:
      return buf.byteLength === 1
        ? { ok: true, opcode, isReleaseAll: true }
        : { ok: false, opcode, error: "invalid_release_all_len" };
    case REMOTE_FRAME.TELEMETRY_PING:
      return buf.byteLength === 1
        ? { ok: true, opcode }
        : { ok: false, opcode, error: "invalid_telemetry_ping_len" };
    default:
      return { ok: false, opcode, error: "unsupported_input_opcode" };
  }
}

/**
 * Validates explicit clipboard text payloads (`<= 64 KB` UTF-8 plain text, zero control-byte smuggling).
 */
export function validateClipboardText(raw: unknown): { ok: true; text: string; bytes: number } | { ok: false; error: string } {
  if (typeof raw !== "string") return { ok: false, error: "clipboard_text_required" };
  const bytes = Buffer.byteLength(raw, "utf8");
  if (bytes > MAX_CLIPBOARD_BYTES) return { ok: false, error: "clipboard_too_large" };
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charCodeAt(i);
    if ((ch < 0x20 && ch !== 0x09 && ch !== 0x0a && ch !== 0x0d) || ch === 0x7f) {
      return { ok: false, error: "forbidden_control_char" };
    }
  }
  return { ok: true, text: raw, bytes };
}
