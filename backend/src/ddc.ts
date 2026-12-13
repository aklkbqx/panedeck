import { existsSync } from "node:fs";
import { networkInterfaces } from "node:os";
import {
  isPrivateLanHost,
  normalizeAllowedPeerUrl,
  type HostPowerCapability,
  type PeerRelayConfig,
  type UsbHubBinding,
} from "./config";
import { normalizeRelayTransportError } from "./hosts/relay-error-normalize";
import { createPlatformAdapter, type UsbDeviceInfo } from "./platform";
import {
  createPersistentHwClient,
  HW_WORKER_BIN,
  resolveHwWorkerBin,
  runWorkerOneshot,
} from "./platform/hw-client";
import {
  isPlaceholderDisplayName,
  loadCommunityProfiles,
  matchMonitorProfile,
  type MonitorProfile,
} from "./profiles";

export { HW_WORKER_BIN };
export type { UsbDeviceInfo };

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
  ddcProbed?: boolean;
  ddcSupported: boolean | null;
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
  ok?: boolean;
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
  authVerified?: boolean;
  inputEnabled?: boolean;
  videoEnabled?: boolean;
  openRemotePorts?: number[];
  remoteReady?: boolean;
  lockScreenActive?: boolean | null;
  activeDisplay?: { width: number; height: number; aspectRatio: string };
  powerCapabilities?: HostPowerCapability[];
}

export interface DiscoveredPeer {
  name: string;
  host: string;
  port: number;
  url: string;
  os: string;
  mac?: string;
  broadcastIp?: string;
}

export interface DdcRunner {
  run(args: string[]): Promise<Record<string, unknown>>;
  close?: () => void;
}

const FAST_LANE_CMDS = new Set([
  "info",
  "display",
  "gamma-get",
  "gamma-set",
  "input",
  "lock-screen",
  "wake",
  "mirror",
  "audio-devices",
  "audio-set-output",
  "net-ports",
]);

function isFastLaneArgs(args: string[]): boolean {
  const cmd = args[0] ?? "";
  if (FAST_LANE_CMDS.has(cmd)) return true;
  return cmd === "displays" && (args.includes("--no-ddc-probe") || args.includes("--fast"));
}

function normalizeContinuousCode(raw: string | undefined): string | null {
  const norm = raw?.trim().toLowerCase() ?? "";
  if (norm === "0x10" || norm === "16") return "0x10";
  if (norm === "0x12" || norm === "18") return "0x12";
  if (norm === "0x62" || norm === "98") return "0x62";
  return null;
}

export function createNativeDdcRunner(
  hwBinPath = process.env.PANEDECK_HW_BIN ?? HW_WORKER_BIN
): DdcRunner {
  let ddcChain: Promise<unknown> = Promise.resolve();
  let fastChain: Promise<unknown> = Promise.resolve();
  const pendingCoalesced = new Map<
    string,
    { val: number; resolvers: Array<(v: Record<string, unknown>) => void> }
  >();

  const useRustWorker = existsSync(hwBinPath);
  const ddcClient = useRustWorker ? createPersistentHwClient(hwBinPath) : null;
  const fastClient = useRustWorker ? createPersistentHwClient(hwBinPath) : null;

  async function execDdcBin(args: string[]): Promise<Record<string, unknown>> {
    return ddcClient ? ddcClient.call(args) : { ok: false, error: "hw_worker_unavailable" };
  }

  async function execFastBin(args: string[]): Promise<Record<string, unknown>> {
    return fastClient ? fastClient.call(args) : { ok: false, error: "hw_worker_unavailable" };
  }

  return {
    run(args: string[]): Promise<Record<string, unknown>> {
      if (isFastLaneArgs(args)) {
        const task = fastChain.then(() => execFastBin(args));
        fastChain = task.catch(() => undefined);
        return task;
      }

      const normCode = args[0] === "set" ? normalizeContinuousCode(args[1]) : null;
      const parsedVal = normCode ? Number(args[2]) : Number.NaN;
      if (normCode && Number.isFinite(parsedVal)) {
        const key = `${normCode}:${args.slice(3).join(",")}`;
        const existing = pendingCoalesced.get(key);
        if (existing) {
          existing.val = parsedVal;
          return new Promise((res) => {
            existing.resolvers.push(res);
          });
        }

        return new Promise((resolveFn) => {
          const entry = { val: parsedVal, resolvers: [resolveFn] };
          pendingCoalesced.set(key, entry);
          ddcChain = ddcChain
            .then(async () => {
              const latest = pendingCoalesced.get(key);
              pendingCoalesced.delete(key);
              if (!latest) return;
              const finalArgs = [args[0], normCode, String(latest.val), ...args.slice(3)];
              const result = await execDdcBin(finalArgs);
              const lastIdx = latest.resolvers.length - 1;
              for (let i = 0; i < latest.resolvers.length; i++) {
                latest.resolvers[i]!(i < lastIdx ? { ...result, coalesced: true } : result);
              }
            })
            .catch(() => undefined);
        });
      }

      const task = ddcChain.then(() => execDdcBin(args));
      ddcChain = task.catch(() => undefined);
      return task;
    },
    close() {
      ddcClient?.close();
      fastClient?.close();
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
      if (info.internal) continue;
      if (info.family === "IPv4") {
        if (isPrivateLanHost(info.address)) ips.push(info.address);
      } else if (info.family === "IPv6") {
        const bare = info.address.split("%")[0]?.toLowerCase() ?? "";
        if (/^(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/i.test(bare)) {
          ips.push(bare);
        }
      }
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

const cachedDisplayMetaByKey = new Map<string, { name: string; edidPnp?: string; fetchedAt: number }>();
const lastKnownDdcSupport = new Map<string, { ddcSupported: boolean; transport: string }>();
let displayMetaRefreshInFlight: Promise<void> | null = null;
let cachedCommunityProfiles: { profiles: MonitorProfile[]; loadedAt: number } | null = null;

function getCachedCommunityProfiles(): MonitorProfile[] {
  const now = Date.now();
  if (cachedCommunityProfiles && now - cachedCommunityProfiles.loadedAt < 60_000) {
    return cachedCommunityProfiles.profiles;
  }
  try {
    const profiles = loadCommunityProfiles();
    cachedCommunityProfiles = { profiles, loadedAt: now };
    return profiles;
  } catch {
    return cachedCommunityProfiles?.profiles ?? [];
  }
}

function displayMetaKey(edidPnp?: string, modelHex?: string): string {
  return `${(edidPnp ?? "").toUpperCase()}:${(modelHex ?? "").toUpperCase()}`;
}

function isGenericDisplayName(name: string | undefined): boolean {
  if (!name) return true;
  const t = name.trim();
  return !t || isPlaceholderDisplayName(t) || /^[A-Z]{3}\s+[0-9A-Fa-f]{4}$/.test(t);
}

function scheduleDisplayMetaHydration(): void {
  if (process.platform !== "darwin" || displayMetaRefreshInFlight) return;
  displayMetaRefreshInFlight = inspectDisplayViaSystemProfiler()
    .then(() => undefined)
    .catch(() => undefined)
    .finally(() => {
      displayMetaRefreshInFlight = null;
    });
}

function parseRawDisplaySummary(
  raw: Record<string, unknown>,
  fallbackName = "External Display",
  profile?: MonitorProfile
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
  const edidProductCode =
    typeof raw.modelHex === "string" && raw.modelHex.trim() && raw.modelHex !== "0x0000"
      ? raw.modelHex.trim()
      : undefined;
  const basePnp =
    (typeof raw.edidPnp === "string" && raw.edidPnp.trim() ? raw.edidPnp.trim().toUpperCase() : undefined) ??
    decodeEdidPnpFromHex(vendorHex);
  const metaEntry = cachedDisplayMetaByKey.get(displayMetaKey(basePnp, edidProductCode));
  const edidPnp = basePnp ?? metaEntry?.edidPnp;
  const rawName = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : undefined;
  const resolvedName =
    rawName && !isGenericDisplayName(rawName)
      ? rawName
      : metaEntry?.name ?? rawName ?? fallbackName;
  const matchedProfile =
    profile ??
    matchMonitorProfile({
      displayName: resolvedName,
      edidPnp,
      edidProductCode,
      profiles: getCachedCommunityProfiles(),
    }).profile;
  return {
    name: resolvedName,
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
        : computePbpDetected({ asleep, pixelWidth: pw, pixelHeight: ph }, matchedProfile),
    edidPnp,
    edidProductCode,
    aspectRatio: deriveAspectRatio(pw, ph),
  };
}

async function inspectDisplayViaNative(
  runner?: DdcRunner,
  profile?: MonitorProfile
): Promise<DisplaySummary | null> {
  if (!runner && !resolveHwWorkerBin()) return null;
  try {
    const raw = runner ? await runner.run(["display"]) : await runWorkerOneshot(["display"]);
    if (!raw?.ok) return null;
    const rawName = typeof raw.name === "string" ? raw.name : undefined;
    const pnp = typeof raw.edidPnp === "string" ? raw.edidPnp : decodeEdidPnpFromHex(typeof raw.vendorHex === "string" ? raw.vendorHex : undefined);
    const model = typeof raw.modelHex === "string" ? raw.modelHex : undefined;
    const existingMeta = cachedDisplayMetaByKey.get(displayMetaKey(pnp, model));
    if (
      process.platform === "darwin" &&
      isGenericDisplayName(rawName) &&
      (!existingMeta || Date.now() - existingMeta.fetchedAt > 60_000)
    ) {
      scheduleDisplayMetaHydration();
    }
    return parseRawDisplaySummary(raw, "External Display", profile);
  } catch {
    return null;
  }
}

export async function inspectConnectedDisplays(
  runner?: DdcRunner,
  opts?: { skipDdcProbe?: boolean }
): Promise<ConnectedDisplay[]> {
  if (!runner && !resolveHwWorkerBin()) return [];
  try {
    const args = opts?.skipDdcProbe ? ["displays", "--no-ddc-probe"] : ["displays"];
    const raw = runner ? await runner.run(args) : await runWorkerOneshot(args);
    if (!raw?.ok || !Array.isArray(raw.displays)) return [];
    let needsHydration = false;
    const items: ConnectedDisplay[] = [];
    for (const item of raw.displays) {
      if (!item || typeof item !== "object") continue;
      const d = item as Record<string, unknown>;
      const pw = typeof d.pixelWidth === "number" && d.pixelWidth > 0 ? d.pixelWidth : null;
      const ph = typeof d.pixelHeight === "number" && d.pixelHeight > 0 ? d.pixelHeight : null;
      const vendorHex = typeof d.vendorHex === "string" ? d.vendorHex : undefined;
      const modelHex = typeof d.modelHex === "string" ? d.modelHex : undefined;
      const edidPnp =
        (typeof d.edidPnp === "string" && d.edidPnp.trim() ? d.edidPnp.trim().toUpperCase() : undefined) ??
        decodeEdidPnpFromHex(vendorHex);
      const rawName = typeof d.name === "string" && d.name.trim() ? d.name.trim() : "External Display";
      const metaKey = displayMetaKey(edidPnp, modelHex);
      const cachedMeta = cachedDisplayMetaByKey.get(metaKey);
      if (!d.builtin && isGenericDisplayName(rawName) && (!cachedMeta || Date.now() - cachedMeta.fetchedAt > 60_000)) {
        needsHydration = true;
      }
      const hydratedName =
        isGenericDisplayName(rawName) && !d.builtin && cachedMeta?.name ? cachedMeta.name : rawName;
      const id = typeof d.id === "string" ? d.id : `disp-${items.length}`;
      const ddcProbed = typeof d.ddcProbed === "boolean" ? d.ddcProbed : d.ddcSupported !== null;
      let ddcSupported: boolean | null;
      let transport: string;
      if (d.ddcSupported === null || d.ddcProbed === false) {
        const prev = lastKnownDdcSupport.get(id);
        ddcSupported = prev ? prev.ddcSupported : Boolean(d.builtin) ? false : null;
        transport = prev ? prev.transport : (typeof d.transport === "string" ? d.transport : "ddc-unprobed");
      } else {
        ddcSupported = Boolean(d.ddcSupported);
        transport = typeof d.transport === "string" ? d.transport : "ddc-native";
        lastKnownDdcSupport.set(id, { ddcSupported, transport });
      }
      items.push({
        id,
        fingerprint: typeof d.fingerprint === "string" ? d.fingerprint : undefined,
        index: typeof d.index === "number" ? d.index : items.length,
        serviceIndex: typeof d.serviceIndex === "number" ? d.serviceIndex : null,
        name: hydratedName,
        connector: typeof d.connector === "string" ? d.connector : undefined,
        vendorHex,
        modelHex,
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
        ddcProbed,
        ddcSupported,
        transport,
      });
    }
    if (process.platform === "darwin" && needsHydration) {
      scheduleDisplayMetaHydration();
    }
    return items;
  } catch {
    return [];
  }
}

async function inspectDisplayViaSystemProfiler(
  profile?: MonitorProfile,
  timeoutMs = 5_000
): Promise<DisplaySummary> {
  const proc = Bun.spawn(["system_profiler", "SPDisplaysDataType", "-json"], {
    stdout: "pipe",
    stderr: "ignore",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill("SIGKILL");
    } catch {
      // already exited
    }
  }, timeoutMs);
  const [text] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  clearTimeout(timer);
  if (timedOut) throw new Error("system_profiler_timeout");
  const data = JSON.parse(text) as {
    SPDisplaysDataType?: Array<{ spdisplays_ndrvs?: Array<Record<string, string>> }>;
  };
  const displays = data.SPDisplaysDataType?.[0]?.spdisplays_ndrvs ?? [];
  const externalPanels = displays.filter(
    (d) => d.spdisplays_connection_type !== "spdisplays_internal"
  );
  const pool = externalPanels.length > 0 ? externalPanels : displays;

  for (const panel of pool) {
    const pName = panel._name?.trim();
    if (!pName || /^spdisplays_/i.test(pName)) continue;
    const pPnp = decodeEdidPnpFromHex(panel["_spdisplays_display-vendor-id"]);
    const rawProd = panel["_spdisplays_display-product-id"]?.trim().replace(/^0x/i, "");
    const pModel = rawProd && /^[0-9a-fA-F]{1,4}$/.test(rawProd) ? `0x${rawProd.padStart(4, "0").toUpperCase()}` : undefined;
    if (pPnp) {
      cachedDisplayMetaByKey.set(displayMetaKey(pPnp, pModel), {
        name: pName,
        edidPnp: pPnp,
        fetchedAt: Date.now(),
      });
    }
  }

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
  const vendorHex = primary["_spdisplays_display-vendor-id"];
  const edidPnp = decodeEdidPnpFromHex(vendorHex);
  const rawProd = primary["_spdisplays_display-product-id"]?.trim().replace(/^0x/i, "");
  const edidProductCode =
    rawProd && /^[0-9a-fA-F]{1,4}$/.test(rawProd) ? `0x${rawProd.padStart(4, "0").toUpperCase()}` : undefined;
  const matchedProfile =
    profile ??
    matchMonitorProfile({
      displayName,
      edidPnp,
      edidProductCode,
      profiles: getCachedCommunityProfiles(),
    }).profile;
  const pbpDetected = computePbpDetected({ asleep, pixelWidth, pixelHeight }, matchedProfile);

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
    edidProductCode,
    aspectRatio: deriveAspectRatio(pixelWidth, pixelHeight),
  };
}

export async function inspectDisplaySummary(
  runner?: DdcRunner,
  profile?: MonitorProfile
): Promise<DisplaySummary> {
  try {
    const native = await inspectDisplayViaNative(runner, profile);
    if (native) return native;
    if (process.platform === "darwin") {
      return await inspectDisplayViaSystemProfiler(profile);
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
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const parsedRaw: unknown = await res.json().catch(() => null);
    const parsed =
      parsedRaw !== null && typeof parsedRaw === "object" && !Array.isArray(parsedRaw)
        ? (parsedRaw as Record<string, unknown>)
        : null;
    const durationMs = Date.now() - startedAt;
    const ok = res.ok && parsed !== null && parsed.ok !== false;
    return {
      ok,
      status: res.status,
      durationMs,
      data: parsed ?? undefined,
      error: ok
        ? undefined
        : typeof parsed?.error === "string"
          ? parsed.error
          : parsed === null && res.ok
            ? "invalid_json_response"
            : `relay_http_${res.status}`,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      durationMs: Date.now() - startedAt,
      error: normalizeRelayTransportError(err, "peer_unreachable"),
    };
  }
}

export async function sendPeerVcp(
  relay: PeerRelayConfig,
  codeHex: string,
  value: number,
  fetchImpl: typeof fetch = fetch,
  opts?: { serviceIndex?: number | null; bypassQuiet?: boolean }
): Promise<{ ok: boolean; error?: string; data?: unknown; durationMs?: number }> {
  const body: Record<string, unknown> = {
    code: codeHex,
    value,
    bypassQuiet: opts?.bypassQuiet ?? true,
  };
  if (typeof opts?.serviceIndex === "number" && Number.isInteger(opts.serviceIndex)) {
    body.serviceIndex = opts.serviceIndex;
  }
  const res = await callPeerRelayAction(relay, "/vcp", {
    method: "POST",
    body,
    timeoutMs: 2500,
    fetchImpl,
  });
  return { ok: res.ok, error: res.error, data: res.data, durationMs: res.durationMs };
}

export function parseRelayHealthFields(
  d: Record<string, unknown>
): Omit<PeerHealth, "configured" | "reachable" | "url" | "latencyMs" | "error" | "authVerified"> {
  const disp = d.activeDisplay as Record<string, unknown> | undefined;
  const capabilities = Array.isArray(d.capabilities)
    ? d.capabilities.filter((c): c is string => typeof c === "string")
    : undefined;
  const powerCapabilities = Array.isArray(d.powerCapabilities)
    ? d.powerCapabilities.filter((c): c is HostPowerCapability => typeof c === "string")
    : capabilities && !capabilities.includes("power")
      ? ([] as HostPowerCapability[])
      : undefined;
  const openRemotePorts = Array.isArray(d.openRemotePorts)
    ? d.openRemotePorts
        .map((p) => Number(p))
        .filter((p) => Number.isInteger(p) && p >= 1 && p <= 65535)
    : undefined;
  return {
    version: typeof d.version === "string" ? d.version : undefined,
    capabilities,
    powerCapabilities,
    ...(typeof d.inputEnabled === "boolean" ? { inputEnabled: d.inputEnabled } : {}),
    ...(typeof d.videoEnabled === "boolean" ? { videoEnabled: d.videoEnabled } : {}),
    ...(openRemotePorts ? { openRemotePorts } : {}),
    ...(typeof d.remoteReady === "boolean" ? { remoteReady: d.remoteReady } : {}),
    ...(typeof d.lockScreenActive === "boolean" || d.lockScreenActive === null
      ? { lockScreenActive: d.lockScreenActive }
      : {}),
    ...(disp && typeof disp.width === "number" && typeof disp.height === "number"
      ? {
          activeDisplay: {
            width: disp.width,
            height: disp.height,
            aspectRatio: typeof disp.aspectRatio === "string" ? disp.aspectRatio : "16:9",
          },
        }
      : {}),
  };
}

/**
 * Probes authenticated `GET /remote/health` first (falling back to `/health` ONLY on HTTP 404
 * for legacy relays) with strict JSON object + `ok === true` validation and hard race timeout.
 */
export async function probeAuthenticatedRelayHealth(opts: {
  origin: string;
  token?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}): Promise<PeerHealth & { transportError?: boolean }> {
  const fetchFn = opts.fetchImpl ?? fetch;
  const nowFn = opts.now ?? (() => Date.now());
  const timeoutMs = Math.max(50, opts.timeoutMs ?? 600);
  const startedAt = nowFn();

  const callJson = async (path: string, remainingMs: number): Promise<PeerRelayActionResult> => {
    const t0 = nowFn();
    const ctrl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const headers: Record<string, string> = {};
    if (opts.token?.trim()) headers["X-Relay-Token"] = opts.token.trim();
    try {
      const fetchP = fetchFn(`${opts.origin}${path}`, {
        method: "GET",
        headers,
        redirect: "error",
        signal: ctrl.signal,
      });
      const timeoutP = new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          ctrl.abort();
          resolve(null);
        }, Math.max(50, remainingMs));
      });
      const res = await Promise.race([fetchP, timeoutP]);
      if (!res) {
        void fetchP.catch(() => undefined);
        return { ok: false, status: 0, durationMs: Math.max(0, nowFn() - t0), error: "health_timeout" };
      }
      const raw: unknown = await res.json().catch(() => null);
      const parsed =
        raw !== null && typeof raw === "object" && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : null;
      const ok = res.ok && parsed !== null && parsed.ok === true;
      return {
        ok,
        status: res.status,
        durationMs: Math.max(0, nowFn() - t0),
        data: parsed ?? undefined,
        error: ok
          ? undefined
          : typeof parsed?.error === "string"
            ? parsed.error
            : parsed === null && res.ok
              ? "invalid_json_response"
              : `relay_http_${res.status}`,
      };
    } catch (err) {
      return {
        ok: false,
        status: 0,
        durationMs: Math.max(0, nowFn() - t0),
        error: normalizeRelayTransportError(err, "unreachable"),
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const primaryRes = await callJson("/remote/health", timeoutMs);
  if (primaryRes.ok && primaryRes.data) {
    return {
      configured: true,
      reachable: true,
      authVerified: true,
      url: opts.origin,
      latencyMs: Math.max(0, nowFn() - startedAt),
      ...parseRelayHealthFields(primaryRes.data),
    };
  }
  if (primaryRes.status === 404) {
    const elapsed = Math.max(0, nowFn() - startedAt);
    const legacyRes = await callJson("/health", Math.max(150, timeoutMs - elapsed));
    if (legacyRes.ok && legacyRes.data) {
      return {
        configured: true,
        reachable: true,
        authVerified: false,
        url: opts.origin,
        latencyMs: Math.max(0, nowFn() - startedAt),
        ...parseRelayHealthFields(legacyRes.data),
      };
    }
    return {
      configured: true,
      reachable: false,
      authVerified: false,
      transportError: legacyRes.status === 0,
      url: opts.origin,
      latencyMs: Math.max(0, nowFn() - startedAt),
      error: legacyRes.error ?? "unreachable",
    };
  }
  return {
    configured: true,
    reachable: false,
    authVerified: false,
    transportError: primaryRes.status === 0,
    url: opts.origin,
    latencyMs: Math.max(0, nowFn() - startedAt),
    error: primaryRes.error ?? "unreachable",
  };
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
  if (!res.ok || res.data?.ok !== true) {
    return {
      configured: true,
      reachable: false,
      url: origin,
      latencyMs: res.durationMs,
      error: res.error ?? (res.ok ? "invalid_health_payload" : "unreachable"),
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
      ...(typeof p.mac === "string" && p.mac.trim() ? { mac: p.mac.trim().toUpperCase() } : {}),
      ...(typeof p.broadcastIp === "string" && p.broadcastIp.trim()
        ? { broadcastIp: p.broadcastIp.trim() }
        : typeof p.bcast === "string" && p.bcast.trim()
          ? { broadcastIp: p.bcast.trim() }
          : {}),
    }))
    .filter((p) => Boolean(p.url && normalizeAllowedPeerUrl(p.url)));
}

/**
 * Holds user-active + display-wake assertions across input/HPD hot-plug windows via PlatformAdapter.
 */
export function holdDisplayWake(seconds = 14): () => void {
  return createPlatformAdapter().holdDisplayWake(seconds);
}
