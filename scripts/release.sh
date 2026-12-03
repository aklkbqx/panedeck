#!/usr/bin/env bash
set -euo pipefail

# Local-only reproducible release helper (zero GitHub Actions / cloud CI dependency).
VERSION="${1:-}"
if [[ -z "$VERSION" ]]; then
  echo "Usage: ./scripts/release.sh <vX.Y.Z>" >&2
  exit 1
fi

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DIST_DIR="${REPO_ROOT}/dist/${VERSION}"
mkdir -p "$DIST_DIR"

echo "==> Running full local QA gate..."
"${REPO_ROOT}/scripts/qa.sh"

echo "==> Building native workers, Rust CLI/TUI + web bundle..."
cd "$REPO_ROOT"
bun run build

UNAME_S="$(uname -s)"
EXT=""
if [[ "${UNAME_S}" == MINGW* || "${UNAME_S}" == MSYS* || "${UNAME_S}" == CYGWIN* || "${OS:-}" == "Windows_NT" ]]; then
  EXT=".exe"
fi

export COPYFILE_DISABLE=1
TAR_ITEMS=(
  LICENSE
  README.md
  CHANGELOG.md
  CONTRIBUTING.md
  CODE_OF_CONDUCT.md
  SECURITY.md
  docs
  packaging
  package.json
  bun.lock
  profiles
  backend/package.json
  backend/src
  backend/data/config.default.json
  "backend/native/panedeck-hw-bin${EXT}"
  "backend/native/panedeck-bin${EXT}"
  web/dist
)

TARBALL="${DIST_DIR}/panedeck-${VERSION}-$(uname -s | tr '[:upper:]' '[:lower:]')-$(uname -m).tar.gz"
tar -czf "$TARBALL" "${TAR_ITEMS[@]}"

echo "==> Verifying release archive contents & native workers..."
if tar -tzf "$TARBALL" | grep -E '(^|/)\._' >/dev/null; then
  echo "ERROR: macOS AppleDouble (._*) metadata leaked into tarball!" >&2
  exit 1
fi
VERIFY_DIR="$(mktemp -d)"
trap 'rm -rf "$VERIFY_DIR"' EXIT
tar -xzf "$TARBALL" -C "$VERIFY_DIR"
"${VERIFY_DIR}/backend/native/panedeck-hw-bin${EXT}" info | grep -Eq '"ok"[[:space:]]*:[[:space:]]*true'
"${VERIFY_DIR}/backend/native/panedeck-bin${EXT}" --version >/dev/null
PANEDECK_HW_SIM=1 "${VERIFY_DIR}/backend/native/panedeck-bin${EXT}" status --direct --json | grep -Eq '"ok"[[:space:]]*:[[:space:]]*true'

if command -v shasum >/dev/null 2>&1; then
  (cd "$DIST_DIR" && shasum -a 256 "$(basename "$TARBALL")" > SHA256SUMS.txt)
else
  (cd "$DIST_DIR" && sha256sum "$(basename "$TARBALL")" > SHA256SUMS.txt)
fi
echo "==> Release archive verified & ready: ${TARBALL}"
echo "==> Optional standalone binary bundle: bun run package:standalone -- --version ${VERSION}"
echo "==> Next: inspect SHA256SUMS.txt and publish via: gh release create ${VERSION} ${DIST_DIR}/*"
