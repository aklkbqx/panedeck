#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORKSPACE_DIR="${REPO_ROOT}/backend/native"
UNAME_S="$(uname -s)"
EXT=""
if [[ "${UNAME_S}" == MINGW* || "${UNAME_S}" == MSYS* || "${UNAME_S}" == CYGWIN* || "${OS:-}" == "Windows_NT" ]]; then
  EXT=".exe"
fi
OUT_BIN="${REPO_ROOT}/backend/native/panedeck-hw-bin${EXT}"
BUILT_BIN="${WORKSPACE_DIR}/target/release/panedeck-hw${EXT}"

if ! command -v cargo >/dev/null 2>&1; then
  echo "cargo not found — install Rust via https://rustup.rs" >&2
  exit 1
fi

echo "Building unified cross-platform Rust hardware worker (panedeck-hw on ${UNAME_S})..."
cargo build --release -p panedeck-hw --manifest-path "${WORKSPACE_DIR}/Cargo.toml"

# Atomic replace onto a fresh inode (required on Apple Silicon macOS to avoid stale kernel CS_BLOB SIGKILL)
TMP_BIN="${OUT_BIN}.tmp.$$"
cp "${BUILT_BIN}" "${TMP_BIN}"
chmod +x "${TMP_BIN}" || true
mv -f "${TMP_BIN}" "${OUT_BIN}"
echo "Built ${OUT_BIN}"
