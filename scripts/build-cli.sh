#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORKSPACE_DIR="${REPO_ROOT}/backend/native"
UNAME_S="$(uname -s)"
EXT=""
if [[ "${UNAME_S}" == MINGW* || "${UNAME_S}" == MSYS* || "${UNAME_S}" == CYGWIN* || "${OS:-}" == "Windows_NT" ]]; then
  EXT=".exe"
fi
OUT_CLI_BIN="${REPO_ROOT}/backend/native/panedeck-bin${EXT}"
BUILT_CLI_BIN="${WORKSPACE_DIR}/target/release/panedeck${EXT}"
OUT_HW_BIN="${REPO_ROOT}/backend/native/panedeck-hw-bin${EXT}"
BUILT_HW_BIN="${WORKSPACE_DIR}/target/release/panedeck-hw${EXT}"

if ! command -v cargo >/dev/null 2>&1; then
  echo "cargo not found — install Rust via https://rustup.rs" >&2
  exit 1
fi

install_atomic() {
  local src="$1"
  local dst="$2"
  # Atomic replace onto a fresh inode (required on Apple Silicon macOS to avoid stale kernel CS_BLOB SIGKILL)
  local tmp="${dst}.tmp.$$"
  cp "${src}" "${tmp}"
  chmod +x "${tmp}" || true
  mv -f "${tmp}" "${dst}"
  echo "Built ${dst}"
}

echo "Building PaneDeck native workspace (panedeck-hw + panedeck-cli on ${UNAME_S})..."
cargo build --release --workspace --manifest-path "${WORKSPACE_DIR}/Cargo.toml"

install_atomic "${BUILT_HW_BIN}" "${OUT_HW_BIN}"
install_atomic "${BUILT_CLI_BIN}" "${OUT_CLI_BIN}"
