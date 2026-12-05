import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { DANGEROUS_VCP_CODES, REPO_ROOT, parseIntStrict, toHexByte } from "./config";

export interface ProfileInputSpec {
  id: string;
  label: string;
  vcp: string;
  value: number;
  hex: string;
}

export interface MonitorProfile {
  schemaVersion: number;
  license: string;
  id: string;
  verified: boolean;
  displayName: string;
  vendor: string;
  edidPnp: string;
  edidProductCodes: string[];
  modelMatchers: string[];
  aspectRatio: string;
  nativeWidth: number;
  nativeHeight: number;
  transports: string[];
  luminanceVcp: string;
  contrastVcp: string;
  speakerVcp: string;
  muteVcp: string;
  pbpVcp: string;
  pbpOnValue: number | null;
  pbpOffValue: number | null;
  pbpReadbackActiveMin: number;
  pbpHalfWidth: number | null;
  pbpSwapVcp: string;
  pbpSwapValue: number | null;
  usbBounceInputVcp: number | null;
  cmdDelayMs: number;
  wakeDelayMs: number;
  inputs: ProfileInputSpec[];
  notes: string;
}

export interface ProfileMatchResult {
  tier: 1 | 2 | 3 | 4;
  confidence: number;
  matchReason: string;
  profile: MonitorProfile;
}

export interface ParsedCapabilities {
  raw: string;
  model: string | null;
  mccsVersion: string | null;
  vcpCodes: string[];
  inputValues: number[];
}

export interface VcpDiffEntry {
  code: string;
  before: number | null;
  after: number | null;
}

/** Safe Tier-1 VCP allowlist probed during Read-Only "Teach Your Monitor" snapshots. */
export const SAFE_INSPECTOR_VCP_CODES = [
  "0x10",
  "0x12",
  "0x14",
  "0x60",
  "0x62",
  "0x8D",
  "0xA5",
  "0xD6",
  "0xDC",
  "0xE0",
  "0xE1",
  "0xE2",
  "0xE3",
  "0xE4",
  "0xE5",
  "0xE6",
  "0xE7",
  "0xE8",
  "0xE9",
  "0xEB",
  "0xF0",
  "0xF1",
  "0xF4",
  "0xF5",
  "0xF6",
] as const;

export const HARD_BLOCKLIST_HEX = Array.from(DANGEROUS_VCP_CODES).map((c) => toHexByte(c));

function parseSimpleYamlMap(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    let val = line.slice(colon + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function splitCsv(val: string | undefined): string[] {
  if (!val) return [];
  return val
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseProfileInputs(val: string | undefined): ProfileInputSpec[] {
  const entries = splitCsv(val);
  const out: ProfileInputSpec[] = [];
  for (const entry of entries) {
    const [id, label, hexRaw] = entry.split("|").map((s) => s.trim());
    if (!id || !label || !hexRaw) continue;
    const parsed = parseIntStrict(hexRaw, 0, 255);
    if (parsed === null) continue;
    out.push({
      id,
      label,
      vcp: "0x60",
      value: parsed,
      hex: toHexByte(parsed),
    });
  }
  return out;
}

export function parseProfileYaml(content: string): MonitorProfile {
  const m = parseSimpleYamlMap(content);
  const optNum = (k: string): number | null => {
    const v = m[k];
    if (!v) return null;
    return parseIntStrict(v, 0, 65535);
  };
  const pbpVcp = m.pbpVcp ?? "";
  const nativeWidth = Number(m.nativeWidth ?? "3840") || 3840;
  const nativeHeight = Number(m.nativeHeight ?? "2160") || 2160;
  const explicitHalfWidth = optNum("pbpHalfWidth");
  const pbpHalfWidth =
    explicitHalfWidth !== null
      ? explicitHalfWidth
      : pbpVcp
        ? Math.round(nativeWidth / 2)
        : null;
  return {
    schemaVersion: Number(m.schemaVersion ?? "1") || 1,
    license: m.license || "CC0-1.0",
    id: m.id || "generic-mccs",
    verified: m.verified === "true",
    displayName: m.displayName || "Universal Display",
    vendor: m.vendor || "Generic",
    edidPnp: m.edidPnp || "ANY",
    edidProductCodes: splitCsv(m.edidProductCodes),
    modelMatchers: splitCsv(m.modelMatchers),
    aspectRatio: m.aspectRatio || "16:9",
    nativeWidth,
    nativeHeight,
    transports: splitCsv(m.transports).length ? splitCsv(m.transports) : ["ddc-native", "software-gamma"],
    luminanceVcp: m.luminanceVcp ?? "0x10",
    contrastVcp: m.contrastVcp ?? "0x12",
    speakerVcp: m.speakerVcp ?? "0x62",
    muteVcp: m.muteVcp ?? "0x8D",
    pbpVcp,
    pbpOnValue: optNum("pbpOnValue"),
    pbpOffValue: optNum("pbpOffValue"),
    pbpReadbackActiveMin: Number(m.pbpReadbackActiveMin ?? "1") || 1,
    pbpHalfWidth,
    pbpSwapVcp: m.pbpSwapVcp ?? "",
    pbpSwapValue: optNum("pbpSwapValue"),
    usbBounceInputVcp: optNum("usbBounceInputVcp"),
    cmdDelayMs: Number(m.cmdDelayMs ?? "60") || 60,
    wakeDelayMs: Number(m.wakeDelayMs ?? "1200") || 1200,
    inputs: parseProfileInputs(m.inputs),
    notes: m.notes || "",
  };
}

function collectYamlFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      results.push(...collectYamlFiles(full));
    } else if (name.endsWith(".yaml") || name.endsWith(".yml")) {
      results.push(full);
    }
  }
  return results.sort();
}

const PROFILES_CACHE_TTL_MS = 30_000;
const profilesCache = new Map<string, { at: number; profiles: MonitorProfile[] }>();

export function loadCommunityProfiles(
  profilesDir = process.env.PANEDECK_PROFILES_DIR?.trim() || join(REPO_ROOT, "profiles")
): MonitorProfile[] {
  const key = resolve(profilesDir);
  const hit = profilesCache.get(key);
  if (hit && Date.now() - hit.at < PROFILES_CACHE_TTL_MS) {
    return hit.profiles.map((p) => ({ ...p, inputs: p.inputs.map((i) => ({ ...i })) }));
  }
  const files = collectYamlFiles(key);
  const loaded: MonitorProfile[] = [];
  for (const file of files) {
    try {
      loaded.push(parseProfileYaml(readFileSync(file, "utf8")));
    } catch {
      // skip malformed profile file
    }
  }
  if (profilesCache.size > 16) profilesCache.clear();
  profilesCache.set(key, { at: Date.now(), profiles: loaded });
  return loaded.map((p) => ({ ...p, inputs: p.inputs.map((i) => ({ ...i })) }));
}

/**
 * Parses an MCCS 0xF3 capability string like:
 * `(prot(monitor)type(lcd)model(499P9)cmds(01 02 03)vcp(10 12 60(0F 10 11 12) 62 8D A5 F6)mccs_ver(2.2))`
 */
export function parseMccsCapabilities(raw: string): ParsedCapabilities {
  const text = (raw ?? "").trim();
  const modelMatch = text.match(/model\(([^)]+)\)/i);
  const verMatch = text.match(/mccs_ver\(([^)]+)\)/i);

  const vcpCodes: string[] = [];
  const inputValues: number[] = [];

  const vcpIdx = text.toLowerCase().indexOf("vcp(");
  if (vcpIdx >= 0) {
    let depth = 0;
    let body = "";
    for (let i = vcpIdx + 4; i < text.length; i++) {
      const ch = text[i]!;
      if (ch === "(") depth++;
      else if (ch === ")") {
        if (depth === 0) break;
        depth--;
      }
      body += ch;
    }

    const inputMatch = body.match(/\b60\(([^)]+)\)/i);
    if (inputMatch) {
      for (const tok of inputMatch[1]!.trim().split(/\s+/)) {
        const val = Number.parseInt(tok, 16);
        if (Number.isInteger(val) && val >= 0 && val <= 255 && !inputValues.includes(val)) {
          inputValues.push(val);
        }
      }
    }

    const stripped = body.replace(/\([^)]*\)/g, " ");
    for (const tok of stripped.trim().split(/\s+/)) {
      if (!/^[0-9a-fA-F]{2}$/.test(tok)) continue;
      const num = Number.parseInt(tok, 16);
      if (DANGEROUS_VCP_CODES.has(num)) continue;
      const hex = toHexByte(num);
      if (!vcpCodes.includes(hex)) vcpCodes.push(hex);
    }
  }

  return {
    raw: text,
    model: modelMatch?.[1]?.trim() ?? null,
    mccsVersion: verMatch?.[1]?.trim() ?? null,
    vcpCodes,
    inputValues,
  };
}

/**
 * 4-Tier Auto-Discovery Matcher:
 *   Tier 1: Exact EDID / Model match in community YAML registry
 *   Tier 2: Synthesized from live MCCS 0xF3 capabilities
 *   Tier 3: Universal VESA MCCS v2.2a baseline (DDC responsive)
 *   Tier 4: Universal Software Fallback (DDC unavailable)
 */
const PLACEHOLDER_DISPLAY_NAME_RE =
  /^(display standby|primary host offline|external display(?:\s+\d+)?|connected display|display\s+\d+|edid missing(?:\s*\(.*\))?|generic pnp monitor|unknown|spdisplays_.*)$/i;

/** Returns true when a reported display name is an offline/standby placeholder rather than a hardware model. */
export function isPlaceholderDisplayName(name?: string): boolean {
  const t = (name ?? "").trim();
  return !t || PLACEHOLDER_DISPLAY_NAME_RE.test(t);
}

/** Prefers real detected hardware names while falling back to the configured monitor name during standby/offline states. */
export function resolveEffectiveDisplayName(detected?: string, configured?: string): string {
  if (detected && !isPlaceholderDisplayName(detected)) return detected.trim();
  return (configured ?? detected ?? "").trim();
}

export function matchMonitorProfile(params: {
  displayName?: string;
  edidPnp?: string;
  edidProductCode?: string;
  configuredProfileId?: string;
  capabilitiesRaw?: string;
  ddcResponsive?: boolean;
  profiles?: MonitorProfile[];
}): ProfileMatchResult {
  const profiles = params.profiles ?? loadCommunityProfiles();
  const generic =
    profiles.find((p) => p.id === "generic-mccs") ??
    parseProfileYaml("id: generic-mccs\ndisplayName: Universal VESA MCCS Baseline\nverified: true\n");

  const nameLower = isPlaceholderDisplayName(params.displayName)
    ? ""
    : (params.displayName ?? "").toLowerCase();
  const pnpUpper = (params.edidPnp ?? "").toUpperCase();
  const rawProdUpper = (params.edidProductCode ?? "").trim().toUpperCase();
  const prodUpper = rawProdUpper && !/^(?:0X)?0+$/.test(rawProdUpper) ? rawProdUpper : "";

  for (const profile of profiles) {
    if (profile.id === "generic-mccs") continue;
    const pnpHit = Boolean(pnpUpper && profile.edidPnp.toUpperCase() === pnpUpper);
    const prodHit = Boolean(
      prodUpper &&
        profile.edidProductCodes.some((c) => c.trim().toUpperCase() === prodUpper)
    );
    const modelHit = profile.modelMatchers.some((m) => m && nameLower.includes(m.toLowerCase()));
    if (pnpHit && prodHit) {
      return {
        tier: 1,
        confidence: 99,
        matchReason: `EDID ${profile.edidPnp}:${prodUpper} matched ${profile.id}`,
        profile,
      };
    }
    if (pnpHit && modelHit) {
      return {
        tier: 1,
        confidence: profile.verified ? 98 : 88,
        matchReason: `EDID ${profile.edidPnp} + model matched ${profile.id}`,
        profile,
      };
    }
    if (modelHit) {
      return {
        tier: 1,
        confidence: profile.verified ? 95 : 84,
        matchReason: `Display name matched community profile ${profile.id}`,
        profile,
      };
    }
  }

  const configuredId = (params.configuredProfileId ?? "").trim();
  if (
    configuredId &&
    configuredId !== "generic-mccs" &&
    (!prodUpper || isPlaceholderDisplayName(params.displayName))
  ) {
    const configuredProfile = profiles.find((p) => p.id === configuredId);
    if (configuredProfile) {
      return {
        tier: 1,
        confidence: configuredProfile.verified ? 92 : 82,
        matchReason: `Configured profile ${configuredProfile.id} preserved while display is standby/unidentified`,
        profile: configuredProfile,
      };
    }
  }

  if (params.capabilitiesRaw) {
    const parsed = parseMccsCapabilities(params.capabilitiesRaw);
    if (parsed.vcpCodes.length >= 2) {
      return {
        tier: 2,
        confidence: 80,
        matchReason: `Parsed MCCS 0xF3 capabilities (${parsed.vcpCodes.length} safe VCP codes)`,
        profile: {
          ...generic,
          id: `auto-${(parsed.model ?? "display").toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
          displayName: parsed.model ?? params.displayName ?? generic.displayName,
        },
      };
    }
  }

  if (params.ddcResponsive !== false) {
    return {
      tier: 3,
      confidence: 70,
      matchReason: "Standard VESA MCCS v2.2a DDC/CI baseline",
      profile: generic,
    };
  }

  return {
    tier: 4,
    confidence: 50,
    matchReason: "Software dimming fallback (DDC/CI unavailable on current bus)",
    profile: {
      ...generic,
      transports: ["software-gamma"],
    },
  };
}

export function computeVcpDiff(
  before: Record<string, { current: number } | undefined>,
  after: Record<string, { current: number } | undefined>
): VcpDiffEntry[] {
  const keys = Array.from(new Set([...Object.keys(before), ...Object.keys(after)])).sort();
  const diffs: VcpDiffEntry[] = [];
  for (const code of keys) {
    const num = parseIntStrict(code, 0, 255);
    if (num !== null && DANGEROUS_VCP_CODES.has(num)) continue;
    const b = typeof before[code]?.current === "number" ? before[code]!.current : null;
    const a = typeof after[code]?.current === "number" ? after[code]!.current : null;
    if (b !== a) {
      diffs.push({ code, before: b, after: a });
    }
  }
  return diffs;
}

export function exportCommunityProfileYaml(params: {
  displayName: string;
  vendor?: string;
  edidPnp?: string;
  aspectRatio?: string;
  nativeWidth?: number;
  nativeHeight?: number;
  diffs: VcpDiffEntry[];
}): string {
  const slug =
    params.displayName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "custom-display";
  const pbpDiff = params.diffs.find(
    (d) => !["0X10", "0X12", "0X60", "0X62", "0X8D", "0XD6"].includes(d.code.toUpperCase())
  );
  const inputDiff = params.diffs.find((d) => d.code.toUpperCase() === "0X60");

  return [
    `# Community Monitor Profile exported by PaneDeck (CC0-1.0 Public Domain)`,
    `schemaVersion: 1`,
    `license: CC0-1.0`,
    `id: ${slug}`,
    `verified: false`,
    `displayName: ${params.displayName}`,
    `vendor: ${params.vendor ?? "Custom"}`,
    `edidPnp: ${params.edidPnp ?? "ANY"}`,
    `aspectRatio: ${params.aspectRatio ?? "16:9"}`,
    `nativeWidth: ${params.nativeWidth ?? 3840}`,
    `nativeHeight: ${params.nativeHeight ?? 2160}`,
    `transports: ddc-native,software-gamma`,
    `luminanceVcp: 0x10`,
    `contrastVcp: 0x12`,
    `speakerVcp: 0x62`,
    `muteVcp: 0x8D`,
    `pbpVcp: ${pbpDiff ? pbpDiff.code : ""}`,
    `pbpOnValue: ${pbpDiff && pbpDiff.after !== null ? pbpDiff.after : ""}`,
    `pbpOffValue: ${pbpDiff && pbpDiff.before !== null ? pbpDiff.before : ""}`,
    `cmdDelayMs: 65`,
    `wakeDelayMs: 1200`,
    `notes: Recorded safely via PaneDeck 2-Tier VCP Diff Recorder.${inputDiff ? ` Input delta ${inputDiff.code}: ${inputDiff.before ?? "?"} -> ${inputDiff.after ?? "?"}.` : ""}`,
    ``,
  ].join("\n");
}
