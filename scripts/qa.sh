#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

echo "[1/6] Typecheck backend + web..."
bun run typecheck

echo "[2/6] Backend unit & security test suite..."
bun test backend/test

echo "[3/6] Rust workspace tests (panedeck-hw + panedeck-cli)..."
cargo test --manifest-path backend/native/Cargo.toml --workspace

echo "[4/6] Community monitor profile schema & blocklist check..."
bun run scripts/validate-profiles.ts

echo "[5/6] Bilingual i18n key parity & hardcoded Thai check..."
bun -e '
  import { readdirSync, readFileSync } from "node:fs";
  import { join } from "node:path";
  import th from "./web/src/i18n/th.json";
  import en from "./web/src/i18n/en.json";
  const thKeys = Object.keys(th).sort();
  const enKeys = Object.keys(en).sort();
  const missingInTh = enKeys.filter((k) => !(k in th));
  const missingInEn = thKeys.filter((k) => !(k in en));
  if (missingInTh.length || missingInEn.length) {
    console.error("i18n mismatch:", { missingInTh, missingInEn });
    process.exit(1);
  }
  const thaiRe = /[\u0E00-\u0E7F]/;
  const bad: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "target") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (full === "web/src/i18n/th.json") continue;
      if (!/\.(ts|tsx|rs|html)$/.test(entry.name)) continue;
      const lines = readFileSync(full, "utf8").split("\n");
      lines.forEach((line, idx) => {
        if (thaiRe.test(line)) bad.push(`${full}:${idx + 1}`);
      });
    }
  };
  walk("backend/src");
  walk("backend/native");
  walk("web/src");
  if (bad.length > 0) {
    console.error("Hardcoded Thai outside web/src/i18n/th.json:", bad.slice(0, 20));
    process.exit(1);
  }
  console.log(`i18n OK (${enKeys.length} keys synced across th & en, 0 hardcoded Thai literals)`);
'

echo "[6/6] Open-source repo sanitization check (0 private leaks allowed)..."
LEAK_PATTERN='/Users/[a-zA-Z0-9._-]+/|C:\\\\Users\\\\[a-zA-Z0-9._-]+\\\\|-----BEGIN (RSA |OPENSSH |EC |DSA )?PRIVATE KEY-----|AKIA[0-9A-Z]{16}'
CUSTOM_PATTERN_FILE="${PANEDECK_LEAK_PATTERNS_FILE:-${HOME}/.config/panedeck/leak-patterns.txt}"
if [[ -r "$CUSTOM_PATTERN_FILE" ]]; then
  EXTRA_PATTERNS="$(grep -v '^[[:space:]]*\(#\|$\)' "$CUSTOM_PATTERN_FILE" | paste -sd'|' - || true)"
  if [[ -n "$EXTRA_PATTERNS" ]]; then
    LEAK_PATTERN="${LEAK_PATTERN}|${EXTRA_PATTERNS}"
  fi
fi
SCAN_FILES=()
while IFS= read -r f; do
  [[ -f "$f" ]] && SCAN_FILES+=("$f")
done < <(
  {
    if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
      git ls-files
      git ls-files --others --exclude-standard
    else
      rg --files --hidden --no-require-git --no-ignore-dot --ignore-file .gitignore \
        --glob '!.git/**' --glob '!.task-brain/**' --glob '!.beads/**'
    fi
  } | sed 's|^\./||' | sort -u | grep -v -E '^(scripts/qa\.sh|backend/native/Cargo\.lock|site/|docs/superpowers/)' || true
)
if (( ${#SCAN_FILES[@]} == 0 )); then
  echo "ERROR: Sanitization check enumerated 0 files (fail-closed)!" >&2
  exit 1
fi
if rg -n -i "$LEAK_PATTERN" "${SCAN_FILES[@]}"; then
  echo "ERROR: Private path or secret pattern detected in tracked files!" >&2
  exit 1
fi
echo "Sanitization check PASSED (0 private leaks across ${#SCAN_FILES[@]} files)."
