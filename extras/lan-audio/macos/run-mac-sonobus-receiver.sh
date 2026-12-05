#!/usr/bin/env bash
set -euo pipefail

SECRET_FILE="${HOME}/.config/panedeck/audio/secret"
ROLE_FILE="${HOME}/.config/panedeck/audio/role"
RECEIVER_SETUP="${HOME}/Library/Application Support/SonoBus/panedeck-audio-receiver.sonobus"
SENDER_SETUP="${HOME}/Library/Application Support/SonoBus/panedeck-audio-sender.sonobus"
ROLE="receiver"
if [[ -f "$ROLE_FILE" ]]; then
  ROLE="$(tr -d '\r\n' < "$ROLE_FILE")"
fi
if [[ "$ROLE" == "sender" && -f "$SENDER_SETUP" ]]; then
  SETUP_FILE="$SENDER_SETUP"
else
  SETUP_FILE="$RECEIVER_SETUP"
fi
SERVER_HOST="${AUDIO_SERVER_HOST:-127.0.0.1}"
SERVER_PORT="${AUDIO_SERVER_PORT:-10999}"
GROUP_NAME="${AUDIO_GROUP_NAME:-panedeck-lan-audio}"
USER_NAME="${AUDIO_USER_NAME:-$(hostname -s 2>/dev/null || echo primary-host)}"

if [[ ! -f "$SECRET_FILE" ]]; then
  echo "Missing secret file: $SECRET_FILE" >&2
  exit 1
fi

GROUP_PASSWORD="$(tr -d '\r\n' < "$SECRET_FILE")"

# Bounded <= 3s wait for aoo-lan-server TCP readiness (aligns with backend startup poll)
wait_deadline=$((SECONDS + 3))
for _ in $(seq 1 10); do
  if nc -z -w 1 127.0.0.1 "$SERVER_PORT" >/dev/null 2>&1; then
    sleep 0.15
    break
  fi
  if [[ $SECONDS -ge $wait_deadline ]]; then
    break
  fi
  sleep 0.2
done

exec /Applications/SonoBus.app/Contents/MacOS/SonoBus \
  --headless \
  -c "${SERVER_HOST}:${SERVER_PORT}" \
  -g "$GROUP_NAME" \
  -p "$GROUP_PASSWORD" \
  -n "$USER_NAME" \
  -l "$SETUP_FILE"
