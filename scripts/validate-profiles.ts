import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DANGEROUS_VCP_CODES, REPO_ROOT, parseIntStrict, toHexByte } from "../backend/src/config";
import { loadCommunityProfiles } from "../backend/src/profiles";

const PROFILES_DIR = join(REPO_ROOT, "profiles");

function collectYamlFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...collectYamlFiles(full));
    else if (name.endsWith(".yaml") || name.endsWith(".yml")) out.push(full);
  }
  return out.sort();
}

export function validateCommunityProfiles(): { ok: boolean; count: number; errors: string[] } {
  const errors: string[] = [];
  if (!existsSync(PROFILES_DIR)) {
    return { ok: false, count: 0, errors: ["profiles directory not found"] };
  }

  const files = collectYamlFiles(PROFILES_DIR);
  const profiles = loadCommunityProfiles();
  if (files.length !== profiles.length) {
    errors.push(`parsed ${profiles.length} profiles but found ${files.length} YAML files`);
  }

  const seenIds = new Set<string>();
  const vcpFields: Array<keyof (typeof profiles)[number]> = [
    "luminanceVcp",
    "contrastVcp",
    "speakerVcp",
    "muteVcp",
    "pbpVcp",
    "pbpSwapVcp",
  ];

  for (let i = 0; i < profiles.length; i++) {
    const p = profiles[i]!;
    const label = p.id || files[i] || `profile#${i}`;
    if (p.schemaVersion !== 1) errors.push(`${label}: invalid schemaVersion (${p.schemaVersion})`);
    if (p.license !== "CC0-1.0") errors.push(`${label}: license must be CC0-1.0`);
    if (!p.id || !/^[a-z0-9-]+$/.test(p.id)) errors.push(`${label}: id must be lowercase kebab-case`);
    if (seenIds.has(p.id)) errors.push(`${label}: duplicate profile id`);
    seenIds.add(p.id);

    if (!p.displayName) errors.push(`${label}: missing displayName`);
    if (!/^(ANY|[A-Z]{3})$/.test(p.edidPnp)) {
      errors.push(`${label}: edidPnp must be 3 uppercase ASCII letters or ANY (got ${p.edidPnp})`);
    }
    if (!/^\d+:\d+$/.test(p.aspectRatio)) {
      errors.push(`${label}: invalid aspectRatio (${p.aspectRatio})`);
    }
    if (!p.transports.length) errors.push(`${label}: transports cannot be empty`);

    for (const field of vcpFields) {
      const val = p[field];
      if (typeof val !== "string" || !val.trim()) continue;
      const num = parseIntStrict(val, 0, 255);
      if (num === null) {
        errors.push(`${label}: invalid VCP byte in ${String(field)} (${val})`);
      } else if (DANGEROUS_VCP_CODES.has(num)) {
        errors.push(`${label}: forbidden factory-reset VCP ${toHexByte(num)} in ${String(field)}`);
      }
    }

    for (const inp of p.inputs) {
      if (!Number.isInteger(inp.value) || inp.value < 0 || inp.value > 255) {
        errors.push(`${label}: invalid 0x60 input enum byte (${inp.value}) in input ${inp.id}`);
      }
    }
  }

  // Raw file check ensuring dangerous factory-reset VCP literals do not sneak into unparsed metadata
  for (const file of files) {
    const raw = readFileSync(file, "utf8");
    const rel = file.slice(REPO_ROOT.length + 1);
    if (/^\s*(pbpVcp|pbpSwapVcp|luminanceVcp|contrastVcp|speakerVcp|muteVcp):\s*0x0[4568Aa]\b/m.test(raw) ||
        /^\s*(pbpVcp|pbpSwapVcp|luminanceVcp|contrastVcp|speakerVcp|muteVcp):\s*0xB0\b/mi.test(raw)) {
      errors.push(`${rel}: raw VCP code overlaps factory-reset hard blocklist`);
    }
  }

  return { ok: errors.length === 0, count: profiles.length, errors };
}

if (import.meta.main) {
  const res = validateCommunityProfiles();
  if (!res.ok) {
    console.error(`Profile validation FAILED (${res.errors.length} error(s)):`);
    for (const e of res.errors) console.error(`  - ${e}`);
    process.exit(1);
  }
  console.log(`Validated ${res.count} CC0-1.0 community monitor profiles cleanly (0 blocklist violations).`);
}
