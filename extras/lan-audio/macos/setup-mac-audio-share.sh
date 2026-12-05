#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
LAN_AUDIO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
SECRET_DIR="${HOME}/.config/panedeck/audio"
SECRET_FILE="${SECRET_DIR}/secret"
BIN_DIR="${HOME}/.local/bin"
SB_DIR="${HOME}/Library/Application Support/SonoBus"
LOG_DIR="${HOME}/Library/Logs/panedeck-audio"
LA_DIR="${HOME}/Library/LaunchAgents"

SERVER_PORT="${AUDIO_SERVER_PORT:-10999}"
LOCAL_UDP_PORT="${AUDIO_MAC_UDP_PORT:-10997}"
OUTPUT_DEVICE="${AUDIO_MAC_OUTPUT_DEVICE:-}"
LOOPBACK_DEVICE="${AUDIO_MAC_LOOPBACK_DEVICE:-BlackHole 2ch}"
JITTER_BUF_SEC="${AUDIO_JITTER_BUF_SEC:-0.024}"
USER_NAME="${AUDIO_USER_NAME:-$(hostname -s 2>/dev/null || echo primary-host)}"

mkdir -p "$SECRET_DIR" "$BIN_DIR" "$SB_DIR" "$LOG_DIR" "$LA_DIR"
chmod 700 "$SECRET_DIR"

if [[ ! -s "$SECRET_FILE" ]]; then
  openssl rand -hex 12 > "$SECRET_FILE"
  chmod 600 "$SECRET_FILE"
fi

xml_escape() {
  python3 -c 'import html, sys; print(html.escape(sys.argv[1], quote=True), end="")' "$1"
}

ESC_JITTER_BUF="$(xml_escape "$JITTER_BUF_SEC")"
ESC_LOCAL_UDP_PORT="$(xml_escape "$LOCAL_UDP_PORT")"
ESC_USER_NAME="$(xml_escape "$USER_NAME")"
ESC_OUTPUT_DEVICE="$(xml_escape "$OUTPUT_DEVICE")"
ESC_LOOPBACK_DEVICE="$(xml_escape "$LOOPBACK_DEVICE")"

FILTER_STATE_XML=$(cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<SonoBusAoO>
  <PARAM id="ingain" value="1.0"/>
  <PARAM id="dry" value="0.0"/>
  <PARAM id="wet" value="1.0"/>
  <PARAM id="defnetbuf" value="${ESC_JITTER_BUF}"/>
  <PARAM id="defnetauto" value="1"/>
  <PARAM id="defsendqual" value="10"/>
  <PARAM id="sendchannels" value="2"/>
  <PARAM id="mastsendmute" value="1.0"/>
  <PARAM id="mastinmute" value="1.0"/>
  <PARAM id="mastrecvmute" value="0.0"/>
  <PARAM id="mastmonsolo" value="0.0"/>
  <PARAM id="metenabled" value="0.0"/>
  <PARAM id="dynamicresampling" value="1.0"/>
  <PARAM id="reconnectlast" value="0.0"/>
  <PARAM id="defPeerLevel" value="1.0"/>
  <ExtraState UseUdpPort="${ESC_LOCAL_UDP_PORT}" ChangeQualForAll="1" ChangeRecvQualForAll="1" reconnServLoss="1" lastUsername="${ESC_USER_NAME}"/>
</SonoBusAoO>
EOF
)

ESCAPED_FILTER=$(python3 -c 'import html, sys; print(html.escape(sys.stdin.read(), quote=True), end="")' <<< "$FILTER_STATE_XML")

SETUP_XML=$(cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>

<PROPERTIES>
  <VALUE name="shouldOverrideSampleRate" val="1"/>
  <VALUE name="shouldCheckForNewVersion" val="0"/>
  <VALUE name="filterStateXML" val="${ESCAPED_FILTER}"/>
  <VALUE name="audioSetup">
    <DEVICESETUP deviceType="CoreAudio"
                 audioOutputDeviceName="${ESC_OUTPUT_DEVICE}"
                 audioInputDeviceName=""
                 audioDeviceRate="48000"
                 audioDeviceBufferSize="128"
                 audioDeviceInChans="0"
                 audioDeviceOutChans="11"/>
  </VALUE>
</PROPERTIES>
EOF
)

SENDER_FILTER_XML=$(cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<SonoBusAoO>
  <PARAM id="ingain" value="1.0"/>
  <PARAM id="dry" value="0.0"/>
  <PARAM id="wet" value="0.0"/>
  <PARAM id="defnetbuf" value="0.016"/>
  <PARAM id="defnetauto" value="1"/>
  <PARAM id="defsendqual" value="10"/>
  <PARAM id="sendchannels" value="2"/>
  <PARAM id="mastsendmute" value="0.0"/>
  <PARAM id="mastinmute" value="0.0"/>
  <PARAM id="mastrecvmute" value="1.0"/>
  <PARAM id="mastmonsolo" value="0.0"/>
  <PARAM id="metenabled" value="0.0"/>
  <PARAM id="dynamicresampling" value="1.0"/>
  <PARAM id="reconnectlast" value="0.0"/>
  <PARAM id="defPeerLevel" value="0.0"/>
  <ExtraState UseUdpPort="${ESC_LOCAL_UDP_PORT}" ChangeQualForAll="1" ChangeRecvQualForAll="1" reconnServLoss="1" lastUsername="${ESC_USER_NAME}"/>
</SonoBusAoO>
EOF
)

ESCAPED_SENDER_FILTER=$(python3 -c 'import html, sys; print(html.escape(sys.stdin.read(), quote=True), end="")' <<< "$SENDER_FILTER_XML")

SENDER_SETUP_XML=$(cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>

<PROPERTIES>
  <VALUE name="shouldOverrideSampleRate" val="1"/>
  <VALUE name="shouldCheckForNewVersion" val="0"/>
  <VALUE name="filterStateXML" val="${ESCAPED_SENDER_FILTER}"/>
  <VALUE name="audioSetup">
    <DEVICESETUP deviceType="CoreAudio"
                 audioOutputDeviceName=""
                 audioInputDeviceName="${ESC_LOOPBACK_DEVICE}"
                 audioDeviceRate="48000"
                 audioDeviceBufferSize="256"
                 audioDeviceInChans="11"
                 audioDeviceOutChans="0"/>
  </VALUE>
</PROPERTIES>
EOF
)

printf '%s\n' "$SETUP_XML" > "${SB_DIR}/panedeck-audio-receiver.sonobus"
printf '%s\n' "$SENDER_SETUP_XML" > "${SB_DIR}/panedeck-audio-sender.sonobus"
printf '%s\n' "$SETUP_XML" > "${SB_DIR}/SonoBus.settings"

if [[ -f "${LAN_AUDIO_DIR}/aoo-lan-server" ]]; then
  cp -f "${LAN_AUDIO_DIR}/aoo-lan-server" "${BIN_DIR}/aoo-lan-server"
  chmod +x "${BIN_DIR}/aoo-lan-server"
fi
cp -f "${SCRIPT_DIR}/run-mac-sonobus-receiver.sh" "${BIN_DIR}/run-mac-sonobus-receiver.sh"
chmod +x "${BIN_DIR}/run-mac-sonobus-receiver.sh"

cat > "${LA_DIR}/dev.panedeck.aooserver.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>dev.panedeck.aooserver</string>
  <key>ProgramArguments</key>
  <array>
    <string>${BIN_DIR}/aoo-lan-server</string>
    <string>${SERVER_PORT}</string>
  </array>
  <key>RunAtLoad</key>
  <false/>
  <key>KeepAlive</key>
  <false/>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>StandardOutPath</key>
  <string>${LOG_DIR}/aoo-lan-server.log</string>
  <key>StandardErrorPath</key>
  <string>${LOG_DIR}/aoo-lan-server.log</string>
</dict>
</plist>
EOF

cat > "${LA_DIR}/dev.panedeck.audio-receiver.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>dev.panedeck.audio-receiver</string>
  <key>ProgramArguments</key>
  <array>
    <string>${BIN_DIR}/run-mac-sonobus-receiver.sh</string>
  </array>
  <key>RunAtLoad</key>
  <false/>
  <key>KeepAlive</key>
  <false/>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>StandardOutPath</key>
  <string>${LOG_DIR}/sonobus-receiver.log</string>
  <key>StandardErrorPath</key>
  <string>${LOG_DIR}/sonobus-receiver.log</string>
</dict>
</plist>
EOF

UID_NUM="$(id -u)"
launchctl bootout "gui/${UID_NUM}/dev.panedeck.audio-receiver" 2>/dev/null || true
launchctl bootout "gui/${UID_NUM}/dev.panedeck.aooserver" 2>/dev/null || true
sleep 0.5
launchctl bootstrap "gui/${UID_NUM}" "${LA_DIR}/dev.panedeck.aooserver.plist"
launchctl bootstrap "gui/${UID_NUM}" "${LA_DIR}/dev.panedeck.audio-receiver.plist"

if [[ "${1:-}" == "--start" ]]; then
  launchctl kickstart -k "gui/${UID_NUM}/dev.panedeck.aooserver"
  sleep 1
  launchctl kickstart -k "gui/${UID_NUM}/dev.panedeck.audio-receiver"
  echo "PaneDeck macOS audio receiver configured and started."
else
  echo "PaneDeck macOS audio receiver plists installed (RunAtLoad=false, KeepAlive=false)."
fi
echo "  Output device: ${OUTPUT_DEVICE:-System Default} (48,000 Hz, 128 samples, output-only)"
echo "  AOO LAN Server port: ${SERVER_PORT}"
echo "  Logs: ${LOG_DIR}"
