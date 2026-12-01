import { existsSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import {
  BACKEND_ROOT,
  isPrivateLanHost,
  normalizeAllowedPeerUrl,
  type PeerRelayConfig,
  type UsbHubBinding,
} from "./config";
import { createPlatformAdapter, type UsbDeviceInfo } from "./platform";
import type { MonitorProfile } from "./profiles";

export type { UsbDeviceInfo };

export const HW_WORKER_BIN = join(
  BACKEND_ROOT,
  "native",
  process.platform === "win32" ? "panedeck-hw-bin.exe" : "panedeck-hw-bin"
);

export interface ConnectedDisplay {
  id: string;
  fingerprint?: string;
  index: number;
  serviceIndex: number | null;
  name: string;
  connector?: string;
  vendorHex?: string;
  modelHex?: string;
  edidPnp?: string;
  pixelWidth: number | null;
  pixelHeight: number | null;
  refreshHz: number | null;
  aspectRatio: string;
  builtin: boolean;
  isMain: boolean;
  asleep: boolean;
  mirrored: boolean;
  edidMissing?: boolean;
  ddcSupported: boolean;
  transport: string;
}

/**
 * Decodes a VESA EDID 16-bit compressed PNP vendor ID (e.g. "410c" -> "PHL", "10ac" -> "DEL").
 */
export function decodeEdidPnpFromHex(vendorHex: string | undefined): string | undefined {
  if (!vendorHex) return undefined;
  const trimmed = vendorHex.trim().replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]{1,4}$/.test(trimmed)) return undefined;
  const raw = Number.parseInt(trimmed, 16) & 0xffff;
  if (raw === 0) return undefined;
  const c1 = (raw >> 10) & 0x1f;
  const c2 = (raw >> 5) & 0x1f;
  const c3 = raw & 0x1f;
  if (c1 < 1 || c1 > 26 || c2 < 1 || c2 > 26 || c3 < 1 || c3 > 26) return undefined;
  return (
    String.fromCharCode(64 + c1) +
    String.fromCharCode(64 + c2) +
    String.fromCharCode(64 + c3)
  );
}

/**
 * Detects PBP half-screen mode dynamically from monitor geometry and matched community profile
 * (supports 49" 5120x1440, 40" 5120x2160, 57" 7680x2160, etc.).
 */
export function computePbpDetected(
  display: Pick<DisplaySummary, "asleep" | "pixelWidth" | "pixelHeight">,
  profile?: Pick<MonitorProfile, "nativeWidth" | "nativeHeight" | "pbpVcp" | "pbpHalfWidth">
): boolean {
  if (display.asleep || !display.pixelWidth || !display.pixelHeight) return false;
  if (!profile || !profile.pbpVcp) return false;
  const expectedHalf =
    profile.pbpHalfWidth ??
    (profile.nativeWidth > 0 ? Math.round(profile.nativeWidth / 2) : null);
  if (!expectedHalf) return false;
  return (
    Math.abs(display.pixelWidth - expectedHalf) <= 8 &&
    (profile.nativeHeight <= 0 || display.pixelHeight <= profile.nativeHeight + 120)
  );
}

export interface VcpValueEntry {
  code: number;
  current: number;
  max: number;
  type: number;
}

export interface DdcStatusResponse {
  ok: boolean;
  serviceIndex?: number;
  responsive?: boolean;
  transport?: string;
  via?: "local" | "windows-relay";
  values?: Record<string, VcpValueEntry>;
  error?: string;
}

export interface UsbHubStatus {
  hubAttachedToMac: boolean;
  webcamDetected: boolean;
  monitorLanDetected: boolean;
  peripherals: string[];
  matchedVidPid?: string;
  devices?: UsbDeviceInfo[];
}

export interface DisplaySummary {
  name: string;
  resolution: string;
  refreshHz: number | null;
  asleep: boolean;
  pixelWidth: number | null;
  pixelHeight: number | null;
  physicalCount: number;
  mirrored: boolean;
  ghostExtendedRisk: boolean;
  edidMissing?: boolean;
  pbpDetected: boolean;
  edidPnp?: string;
  edidProductCode?: string;
  aspectRatio?: string;
}

export interface PeerHealth {
  configured: boolean;
  reachable: boolean;
  url?: string;
  version?: string;
  capabilities?: string[];
  latencyMs?: number;
  error?: string;
}

export interface DiscoveredPeer {
  name: string;
  host: string;
  port: number;
  url: string;
  os: string;
}

export interface DdcRunner {
  run(args: string[]): Promise<Record<string, unknown>>;
  close?: () => void;
}

interface PendingRpc {
  resolve: (v: Record<string, unknown>) => void;
}

/**
 * Persistent stdio JSON-RPC client for the Rust `panedeck-hw` daemon.
 * Eliminates per-command process spawn overhead and enforces the Rust IPC factory-reset blocklist.
 */
function createPersistentHwClient(hwBin: string) {
  let proc: ReturnType<typeof Bun.spawn> | null = null;
  let nextId = 1;
  const inflight = new Map<number, PendingRpc>();
  let readerActive = false;

  const failAll = (reason: string) => {
    for (const [id, pending] of inflight.entries()) {
      inflight.delete(id);
      pending.resolve({ ok: false, error: reason });
    }
  };

  const ensureSpawned = () => {
    if (proc) return true;
    try {
      proc = Bun.spawn([hwBin, "stdio"], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      if (!readerActive && proc.stdout && typeof proc.stdout !== "number") {
        readerActive = true;
        const stream = proc.stdout;
        void (async () => {
          const decoder = new TextDecoder();
          let buf = "";
          try {
            for await (const chunk of stream) {
              buf += decoder.decode(chunk, { stream: true });
              let nl = buf.indexOf("\n");
              while (nl >= 0) {
                const line = buf.slice(0, nl).trim();
                buf = buf.slice(nl + 1);
                if (line) {
                  try {
                    const parsed = JSON.parse(line) as {
                      id?: number;
                      result?: Record<string, unknown>;
                    };
                    if (typeof parsed.id === "number") {
                      const entry = inflight.get(parsed.id);
                      if (entry) {
                        inflight.delete(parsed.id);
                        entry.resolve(parsed.result ?? { ok: false, error: "empty_hw_result" });
                      }
                    }
                  } catch {
                    // ignore malformed line
                  }
                }
                nl = buf.indexOf("\n");
              }
            }
          } finally {
            readerActive = false;
            proc = null;
            failAll("hw_worker_exited");
          }
        })();
      }
      return true;
    } catch {
      proc = null;
      return false;
    }
  };

  const call = (args: string[]): Promise<Record<string, unknown>> => {
    if (!ensureSpawned() || !proc?.stdin || typeof proc.stdin === "number") {
      return Promise.resolve({ ok: false, error: "hw_worker_unavailable" });
    }
    const id = nextId++;
    const line = JSON.stringify({ id, args }) + "\n";
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (inflight.delete(id)) {
          resolve({ ok: false, error: "hw_worker_timeout" });
        }
      }, 10_000);
      inflight.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
      });
      try {
        (proc!.stdin as { write: (s: string) => void; flush?: () => void }).write(line);
        (proc!.stdin as { flush?: () => void }).flush?.();
      } catch {
        clearTimeout(timer);
        inflight.delete(id);
        resolve({ ok: false, error: "hw_worker_write_failed" });
      }
    });
  };

  const close = () => {
    if (proc) {
      try {
        proc.kill();
      } catch {
        // ignore
      }
      proc = null;
    }
    failAll("hw_worker_closed");
  };

  return { call, close };
}

export function createNativeDdcRunner(
  hwBinPath = process.env.PANEDECK_HW_BIN ?? HW_WORKER_BIN
): DdcRunner {
  let chain: Promise<unknown> = Promise.resolve();
  const pendingCoalesced = new Map<
    string,
    { val: number; resolve: (v: Record<string, unknown>) => void }
  >();

  const useRustWorker = existsSync(hwBinPath);
  const hwClient = useRustWorker ? createPersistentHwClient(hwBinPath) : null;

  async function execBin(args: string[]): Promise<Record<string, unknown>> {
    if (hwClient) {
      return hwClient.call(args);
    }
    return { ok: false, error: "hw_worker_unavailable" };
  }

  return {
    run(args: string[]): Promise<Record<string, unknown>> {
      const isContinuousSet =
        args[0] === "set" &&
        (args[1] === "0x10" || args[1] === "0x12" || args[1] === "0x62");

      if (isContinuousSet) {
        const key = `${args[1]}:${args.slice(3).join(",")}`;
        const existing = pendingCoalesced.get(key);
        if (existing) {
          existing.val = Number(args[2]);
          return new Promise((res) => {
            const prevResolve = existing.resolve;
            existing.resolve = (result) => {
              prevResolve({ ...result, coalesced: true });
              res(result);
            };
          });
        }

        return new Promise((resolveFn) => {
          const entry = { val: Number(args[2]), resolve: resolveFn };
          pendingCoalesced.set(key, entry);
          chain = chain.then(async () => {
            const latest = pendingCoalesced.get(key);
            pendingCoalesced.delete(key);
            if (!latest) return;
            const finalArgs = [args[0], args[1], String(latest.val), ...args.slice(3)];
            const result = await execBin(finalArgs);
            latest.resolve(result);
          });
        });
      }

      const task = chain.then(() => execBin(args));
      chain = task.catch(() => undefined);
      return task;
    },
    close() {
      hwClient?.close();
    },
  };
}

/**
 * Discovers local private LAN (RFC1918) and overlay VPN (CGNAT/Tailscale 100.64/10, 10.x)
 * IPv4 interfaces dynamically without hardcoded private subnets.
 */
export function getNetworkUrls(port: number): { lan: string[]; zerotier: string[] } {
  const lan: string[] = [];
  const overlay: string[] = [];
  const ifaces = networkInterfaces();
  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family !== "IPv4" || info.internal) continue;
      if (!isPrivateLanHost(info.address)) continue;
      const isOverlay =
        info.address.startsWith("100.") ||
        /^utun|^zt|^wg|^tailscale/i.test(name);
      if (isOverlay) {
        overlay.push(`http://${info.address}:${port}`);
      } else {
        lan.push(`http://${info.address}:${port}`);
      }
    }
  }
  return {
    lan: Array.from(new Set(lan)),
    zerotier: Array.from(new Set(overlay)),
  };
}

export function getLocalInterfaceIps(): string[] {
  const ips: string[] = [];
  const ifaces = networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family !== "IPv4" || info.internal) continue;
      if (isPrivateLanHost(info.address)) ips.push(info.address);
    }
  }
  return Array.from(new Set(ips));
}

export async function inspectUsbHub(binding?: UsbHubBinding): Promise<UsbHubStatus> {
  return createPlatformAdapter().inspectUsbHub(binding);
}

function parsePixelDimensions(raw: string | undefined): [number | null, number | null] {
  if (!raw) return [null, null];
  const m = raw.match(/(\d+)\s*[x×]\s*(\d+)/i);
  if (!m) return [null, null];
  return [Number.parseInt(m[1], 10), Number.parseInt(m[2], 10)];
}

function deriveAspectRatio(w: number | null, h: number | null): string {
  if (!w || !h) return "16:9";
  const r = w / h;
  if (r >= 3.1) return "32:9";
  if (r >= 2.1) return "21:9";
  if (r >= 1.55) return "16:9";
  return "16:10";
}

let cachedDisplayMeta: { name: string; edidPnp?: string; fetchedAt: number } | null = null;
let displayMetaRefreshInFlight: Promise<void> | null = null;

function resolveDisplayToolBin(): string | null {
  return existsSync(HW_WORKER_BIN) ? HW_WORKER_BIN : null;
}

async function runWorkerOneshot(args: string[]): Promise<Record<string, unknown>> {
  const bin = resolveDisplayToolBin();
  if (!bin) return { ok: false, error: "hw_worker_missing" };
  try {
    const proc = Bun.spawn([bin, ...args], { stdout: "pipe", stderr: "pipe" });
    const text = await new Response(proc.stdout).text();
    await proc.exited;
    if (!text.trim()) return { ok: false, error: "empty_hw_output" };
    return JSON.parse(text.trim()) as Record<string, unknown>;
  } catch {
    return { ok: false, error: "hw_oneshot_failed" };
  }
}

function scheduleDisplayMetaHydration(): void {
  if (process.platform !== "darwin" || displayMetaRefreshInFlight) return;
  displayMetaRefreshInFlight = inspectDisplayViaSystemProfiler()
    .then((sp) => {
      if (sp && sp.name && sp.name !== "Display Standby") {
        cachedDisplayMeta = {
          name: sp.name,
          edidPnp: sp.edidPnp,
          fetchedAt: Date.now(),
        };
      }
    })
    .catch(() => undefined)
    .finally(() => {
      displayMetaRefreshInFlight = null;
    });
}

function parseRawDisplaySummary(
  raw: Record<string, unknown>,
  fallbackName = "External Display"
): DisplaySummary {
  const pw = typeof raw.pixelWidth === "number" && raw.pixelWidth > 0 ? raw.pixelWidth : null;
  const ph = typeof raw.pixelHeight === "number" && raw.pixelHeight > 0 ? raw.pixelHeight : null;
  const hz = typeof raw.refreshHz === "number" && raw.refreshHz > 0 ? raw.refreshHz : null;
  const physicalCount = typeof raw.physicalCount === "number" ? raw.physicalCount : 1;
  if (raw.edidMissing === true) {
    return {
      name: "EDID Missing (Fallback)",
      resolution: pw && ph ? `${pw} × ${ph}` : "Fallback",
      refreshHz: hz,
      asleep: Boolean(raw.asleep),
      pixelWidth: pw,
      pixelHeight: ph,
      physicalCount: 0,
      edidMissing: true,
      mirrored: false,
      ghostExtendedRisk: false,
      pbpDetected: false,
      aspectRatio: deriveAspectRatio(pw, ph),
    };
  }
  if (physicalCount === 0 && raw.asleep === true) {
    return {
      name: "Display Standby",
      resolution: "Standby",
      refreshHz: null,
      asleep: true,
      pixelWidth: null,
      pixelHeight: null,
      physicalCount: 0,
      edidMissing: false,
      mirrored: false,
      ghostExtendedRisk: false,
      pbpDetected: false,
      aspectRatio: "16:9",
    };
  }
  const asleep = Boolean(raw.asleep);
  const vendorHex = typeof raw.vendorHex === "string" ? raw.vendorHex : undefined;
  const edidPnp =
    (typeof raw.edidPnp === "string" && raw.edidPnp.trim() ? raw.edidPnp.trim().toUpperCase() : undefined) ??
    decodeEdidPnpFromHex(vendorHex) ??
    cachedDisplayMeta?.edidPnp;
  const edidProductCode =
    typeof raw.modelHex === "string" && raw.modelHex.trim() && raw.modelHex !== "0x0000"
      ? raw.modelHex.trim()
      : undefined;
  const rawName = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : undefined;
  return {
    name: rawName ?? cachedDisplayMeta?.name ?? fallbackName,
    resolution: pw && ph ? `${pw} × ${ph}` : "External",
    refreshHz: hz,
    asleep,
    pixelWidth: pw,
    pixelHeight: ph,
    physicalCount,
    edidMissing: false,
    mirrored: Boolean(raw.mirrored),
    ghostExtendedRisk: !asleep && Boolean(raw.ghostExtendedRisk),
    pbpDetected:
      typeof raw.pbpDetected === "boolean"
        ? raw.pbpDetected
        : computePbpDetected({ asleep, pixelWidth: pw, pixelHeight: ph }),
    edidPnp,
    edidProductCode,
    aspectRatio: deriveAspectRatio(pw, ph),
  };
}

async function inspectDisplayViaNative(runner?: DdcRunner): Promise<DisplaySummary | null> {
  if (!runner && !resolveDisplayToolBin()) return null;
  try {
    const raw = runner ? await runner.run(["display"]) : await runWorkerOneshot(["display"]);
    if (!raw?.ok) return null;
    if (
      process.platform === "darwin" &&
      (!cachedDisplayMeta || Date.now() - cachedDisplayMeta.fetchedAt > 60_000)
    ) {
      scheduleDisplayMetaHydration();
    }
    return parseRawDisplaySummary(raw);
  } catch {
    return null;
  }
}

export async function inspectConnectedDisplays(
  runner?: DdcRunner,
  opts?: { skipDdcProbe?: boolean }
): Promise<ConnectedDisplay[]> {
  if (!runner && !resolveDisplayToolBin()) return [];
  try {
    const args = opts?.skipDdcProbe ? ["displays", "--no-ddc-probe"] : ["displays"];
    const raw = runner ? await runner.run(args) : await runWorkerOneshot(args);
    if (!raw?.ok || !Array.isArray(raw.displays)) return [];
    if (
      process.platform === "darwin" &&
      (!cachedDisplayMeta || Date.now() - cachedDisplayMeta.fetchedAt > 60_000)
    ) {
      scheduleDisplayMetaHydration();
    }
    const items: ConnectedDisplay[] = [];
    for (const item of raw.displays) {
      if (!item || typeof item !== "object") continue;
      const d = item as Record<string, unknown>;
      const pw = typeof d.pixelWidth === "number" && d.pixelWidth > 0 ? d.pixelWidth : null;
      const ph = typeof d.pixelHeight === "number" && d.pixelHeight > 0 ? d.pixelHeight : null;
      const vendorHex = typeof d.vendorHex === "string" ? d.vendorHex : undefined;
      const edidPnp =
        (typeof d.edidPnp === "string" && d.edidPnp.trim() ? d.edidPnp.trim().toUpperCase() : undefined) ??
        decodeEdidPnpFromHex(vendorHex);
      const rawName = typeof d.name === "string" && d.name.trim() ? d.name.trim() : "External Display";
      const isGenericHexName = /^[A-Z]{3}\s+[0-9A-Fa-f]{4}$/.test(rawName);
      const hydratedName =
        isGenericHexName && !d.builtin && cachedDisplayMeta?.name && cachedDisplayMeta.edidPnp === edidPnp
          ? cachedDisplayMeta.name
          : rawName;
      items.push({
        id: typeof d.id === "string" ? d.id : `disp-${items.length}`,
        fingerprint: typeof d.fingerprint === "string" ? d.fingerprint : undefined,
        index: typeof d.index === "number" ? d.index : items.length,
        serviceIndex: typeof d.serviceIndex === "number" ? d.serviceIndex : null,
        name: hydratedName,
        connector: typeof d.connector === "string" ? d.connector : undefined,
        vendorHex,
        modelHex: typeof d.modelHex === "string" ? d.modelHex : undefined,
        edidPnp,
        pixelWidth: pw,
        pixelHeight: ph,
        refreshHz: typeof d.refreshHz === "number" ? d.refreshHz : null,
        aspectRatio:
          typeof d.aspectRatio === "string" && d.aspectRatio ? d.aspectRatio : deriveAspectRatio(pw, ph),
        builtin: Boolean(d.builtin),
        isMain: Boolean(d.isMain),
        asleep: Boolean(d.asleep),
        mirrored: Boolean(d.mirrored),
        edidMissing: Boolean(d.edidMissing),
        ddcSupported: Boolean(d.ddcSupported),
        transport: typeof d.transport === "string" ? d.transport : "ddc-native",
      });
    }
    return items;
  } catch {
    return [];
  }
}

async function inspectDisplayViaSystemProfiler(): Promise<DisplaySummary> {
  const proc = Bun.spawn(["system_profiler", "SPDisplaysDataType", "-json"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const text = await new Response(proc.stdout).text();
  await proc.exited;
  const data = JSON.parse(text) as {
    SPDisplaysDataType?: Array<{ spdisplays_ndrvs?: Array<Record<string, string>> }>;
  };
  const displays = data.SPDisplaysDataType?.[0]?.spdisplays_ndrvs ?? [];
  const externalPanels = displays.filter(
    (d) => d.spdisplays_connection_type !== "spdisplays_internal"
  );
  const pool = externalPanels.length > 0 ? externalPanels : displays;

  const primary =
    pool.find((d) => d.spdisplays_mirror_status === "spdisplays_master_mirror") ??
    pool.find((d) => d.spdisplays_main === "spdisplays_yes") ??
    pool[0];

  if (!primary) {
    return {
      name: "Display Standby",
      resolution: "Standby",
      refreshHz: null,
      asleep: true,
      pixelWidth: null,
      pixelHeight: null,
      physicalCount: 0,
      mirrored: false,
      ghostExtendedRisk: false,
      pbpDetected: false,
      aspectRatio: "16:9",
    };
  }

  const primaryName = primary._name ?? "External Display";
  const displayName = /^spdisplays_/i.test(primaryName.trim()) ? "External Display" : primaryName;
  const sameModelPanels = pool.filter((d) => (d._name ?? "") === primaryName);
  const resStr = primary._spdisplays_resolution ?? primary.spdisplays_resolution ?? "";
  const hzMatch = resStr.match(/@\s*([\d.]+)\s*Hz/i);
  const rawPixels = primary._spdisplays_pixels ?? primary.spdisplays_pixelresolution ?? "3840 x 2160";
  const [pixelWidth, pixelHeight] = parsePixelDimensions(rawPixels);
  const asleep = primary.spdisplays_asleep === "spdisplays_yes";
  const mirrored = sameModelPanels.some((d) => d.spdisplays_mirror === "spdisplays_on");
  const ghostExtendedRisk = !asleep && sameModelPanels.length >= 2 && !mirrored;
  const pbpDetected = computePbpDetected({ asleep, pixelWidth, pixelHeight });
  const vendorHex = primary["_spdisplays_display-vendor-id"];
  const edidPnp = decodeEdidPnpFromHex(vendorHex);

  cachedDisplayMeta = { name: displayName, edidPnp, fetchedAt: Date.now() };

  return {
    name: displayName,
    resolution: rawPixels.replace(" x ", " × "),
    refreshHz: hzMatch ? Number.parseFloat(hzMatch[1]) : null,
    asleep,
    pixelWidth,
    pixelHeight,
    physicalCount: sameModelPanels.length,
    mirrored,
    ghostExtendedRisk,
    pbpDetected,
    edidPnp,
    aspectRatio: deriveAspectRatio(pixelWidth, pixelHeight),
  };
}

export async function inspectDisplaySummary(runner?: DdcRunner): Promise<DisplaySummary> {
  try {
    const native = await inspectDisplayViaNative(runner);
    if (native) return native;
    if (process.platform === "darwin") {
      return await inspectDisplayViaSystemProfiler();
    }
  } catch {
    // fall through to neutral fallback
  }
  return {
    name: "Connected Display",
    resolution: "3840 × 2160",
    refreshHz: 60,
    asleep: false,
    pixelWidth: 3840,
    pixelHeight: 2160,
    physicalCount: 1,
    mirrored: false,
    ghostExtendedRisk: false,
    pbpDetected: false,
    aspectRatio: "16:9",
  };
}

export interface PeerRelayActionResult {
  ok: boolean;
  status: number;
  durationMs: number;
  data?: Record<string, unknown>;
  error?: string;
}

/**
 * Calls a fixed-action endpoint on the Windows Peer Relay over private LAN HTTP
 * with SSRF allowlist enforcement and X-Relay-Token authentication.
 */
export async function callPeerRelayAction(
  relay: PeerRelayConfig | undefined,
  path: string,
  opts?: {
    method?: "GET" | "POST";
    body?: Record<string, unknown>;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
  }
): Promise<PeerRelayActionResult> {
  const startedAt = Date.now();
  const origin = relay ? normalizeAllowedPeerUrl(relay.windowsUrl) : null;
  if (!relay?.enabled || !origin) {
    return { ok: false, status: 0, durationMs: 0, error: "peer_not_configured" };
  }
  const method = opts?.method ?? "POST";
  const fetchFn = opts?.fetchImpl ?? fetch;
  const timeoutMs = opts?.timeoutMs ?? 2500;
  const cleanPath = path.startsWith("/") ? path : `/${path}`;

  try {
    const headers: Record<string, string> = {};
    if (opts?.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    if (relay.token?.trim()) {
      headers["X-Relay-Token"] = relay.token.trim();
    }
    const res = await fetchFn(`${origin}${cleanPath}`, {
      method,
      headers,
      body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const parsed = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    const durationMs = Date.now() - startedAt;
    const ok = res.ok && parsed?.ok !== false;
    return {
      ok,
      status: res.status,
      durationMs,
      data: parsed ?? undefined,
      error: ok
        ? undefined
        : typeof parsed?.error === "string"
          ? parsed.error
          : `relay_http_${res.status}`,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      durationMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message : "peer_unreachable",
    };
  }
}

export async function sendPeerVcp(
  relay: PeerRelayConfig,
  codeHex: string,
  value: number,
  fetchImpl: typeof fetch = fetch
): Promise<{ ok: boolean; error?: string; data?: unknown; durationMs?: number }> {
  const res = await callPeerRelayAction(relay, "/vcp", {
    method: "POST",
    body: { code: codeHex, value },
    timeoutMs: 2500,
    fetchImpl,
  });
  return { ok: res.ok, error: res.error, data: res.data, durationMs: res.durationMs };
}

export async function checkPeerHealth(
  relay: PeerRelayConfig,
  fetchImpl: typeof fetch = fetch
): Promise<PeerHealth> {
  const origin = normalizeAllowedPeerUrl(relay.windowsUrl);
  if (!relay.enabled || !origin) return { configured: false, reachable: false };
  const res = await callPeerRelayAction(relay, "/health", {
    method: "GET",
    timeoutMs: 1500,
    fetchImpl,
  });
  if (!res.ok) {
    return {
      configured: true,
      reachable: false,
      url: origin,
      latencyMs: res.durationMs,
      error: res.error ?? "unreachable",
    };
  }
  const caps = Array.isArray(res.data?.capabilities)
    ? res.data.capabilities.filter((c): c is string => typeof c === "string")
    : undefined;
  return {
    configured: true,
    reachable: true,
    url: origin,
    version: typeof res.data?.version === "string" ? res.data.version : undefined,
    capabilities: caps,
    latencyMs: res.durationMs,
  };
}

/** Discovers `_panedeck-peer._tcp.local.` relays on the local subnet via `panedeck-hw discover`. */
export async function discoverLanPeers(timeoutMs = 800): Promise<DiscoveredPeer[]> {
  const res = await runWorkerOneshot(["discover", "--timeout-ms", String(timeoutMs)]);
  if (!res?.ok || !Array.isArray(res.peers)) return [];
  return res.peers
    .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === "object"))
    .map((p) => ({
      name: typeof p.name === "string" ? p.name : "PaneDeck Peer",
      host: typeof p.host === "string" ? p.host : "",
      port: typeof p.port === "number" ? p.port : 3850,
      url: typeof p.url === "string" ? p.url : "",
      os: typeof p.os === "string" ? p.os : "unknown",
    }))
    .filter((p) => Boolean(p.url && normalizeAllowedPeerUrl(p.url)));
}

/**
 * Holds user-active + display-wake assertions across input/HPD hot-plug windows via PlatformAdapter.
 */
export function holdDisplayWake(seconds = 14): () => void {
  return createPlatformAdapter().holdDisplayWake(seconds);
}
