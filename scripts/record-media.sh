#!/usr/bin/env bash
# Record real TUI and CLI GIFs using Charm vhs against the compiled panedeck-bin --sim.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

for tool in vhs ttyd ffmpeg; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "error: '$tool' is not installed (brew install vhs installs ttyd and ffmpeg)." >&2
    exit 1
  fi
done

BIN_SRC="$ROOT_DIR/backend/native/panedeck-bin"
if [[ ! -x "$BIN_SRC" ]]; then
  echo "error: $BIN_SRC not found; run 'fleet exec -- ./scripts/build-cli.sh' first." >&2
  exit 1
fi

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/panedeck-media-XXXXXX")"
trap 'rm -rf "$WORK_DIR"' EXIT
BIN_DIR="$WORK_DIR/bin"
LOG="$WORK_DIR/invocations.log"
mkdir -p "$BIN_DIR" "$WORK_DIR/home/.config" "$WORK_DIR/docs/assets"

cat >"$BIN_DIR/panedeck" <<EOF
#!/usr/bin/env bash
status=0
"$BIN_SRC" --sim "\$@" || status=\$?
echo "\$status \$*" >>"$LOG"
exit "\$status"
EOF
chmod +x "$BIN_DIR/panedeck"

export PATH="$BIN_DIR:$PATH"
export HOME="$WORK_DIR/home"
export XDG_CONFIG_HOME="$WORK_DIR/home/.config"
export TZ="UTC"
export TERM="xterm-256color"
unset NO_COLOR
export COLORTERM="truecolor"

encode_gif() {
  local src="$1" dst="$2" palette="$3"
  ffmpeg -v error -y -i "$src" -vf "fps=16,scale=1100:-1:flags=lanczos,palettegen=stats_mode=diff" "$palette"
  ffmpeg -v error -y -i "$src" -i "$palette" -lavfi "fps=16,scale=1100:-1:flags=lanczos[x];[x][1:v]paletteuse=dither=sierra2_4a:diff_mode=rectangle" "$dst"
}

cd "$WORK_DIR"
for name in tui cli; do
  tape="$ROOT_DIR/scripts/tapes/${name}.tape"
  echo "==> Recording $name..."
  : >"$LOG"
  vhs "$tape"
  if [[ ! -s "$LOG" ]]; then
    echo "error: $name did not invoke wrapper panedeck binary." >&2
    exit 1
  fi
  if [[ "$name" == "tui" ]] && grep -qv '^0 ' "$LOG"; then
    echo "error: tui recording failed:" >&2
    cat "$LOG" >&2
    exit 1
  fi
  if [[ "$name" == "cli" ]]; then
    if grep -v ' vcp set 0x04 1$' "$LOG" | grep -qv '^0 '; then
      echo "error: unexpected failing command in cli recording:" >&2
      cat "$LOG" >&2
      exit 1
    fi
    if ! grep -q '^[^0].* vcp set 0x04 1$' "$LOG"; then
      echo "error: expected vcp set 0x04 1 to fail safely in cli recording!" >&2
      cat "$LOG" >&2
      exit 1
    fi
  fi
  encode_gif "docs/assets/${name}.mp4" "docs/assets/${name}.gif" "$WORK_DIR/${name}-palette.png"
done

mkdir -p "$ROOT_DIR/docs/assets" /tmp/panedeck-media-check
cp -f docs/assets/tui.gif docs/assets/cli.gif "$ROOT_DIR/docs/assets/"

ffmpeg -v error -y -ss 1.6 -i docs/assets/tui.mp4 -frames:v 1 /tmp/panedeck-media-check/tui-1.png
ffmpeg -v error -y -ss 6.8 -i docs/assets/tui.mp4 -frames:v 1 /tmp/panedeck-media-check/tui-2.png
ffmpeg -v error -y -ss 2.4 -i docs/assets/cli.mp4 -frames:v 1 /tmp/panedeck-media-check/cli-1.png
ffmpeg -v error -y -sseof -0.5 -i docs/assets/cli.mp4 -frames:v 1 /tmp/panedeck-media-check/cli-2.png

ls -lh "$ROOT_DIR/docs/assets/tui.gif" "$ROOT_DIR/docs/assets/cli.gif" /tmp/panedeck-media-check/*.png
