# Optional 48 kHz LAN Audio Bridge (`extras/lan-audio/`)

This directory contains an **optional** uncompressed PCM LAN audio bridge between a Windows workstation and a macOS host using third-party tools:

- **AOO Rendezvous Server** (`aoo-lan-server.cpp`) — optional local AOO signaling server
- **SonoBus** (`--headless`) — third-party AOO audio client (installed separately by the user)
- **VB-Audio Virtual Cable** (Windows) — proprietary virtual audio cable (installed separately by the user)

PaneDeck core builds, packages, and the Rust `panedeck-hw relay` omit this module by default so core installations have zero external third-party audio dependencies.

## Layout

- `aoo-lan-server.cpp` — minimal C++ signaling server (compile manually against `libaoo`)
- `macos/setup-mac-audio-share.sh` — installs user-level `launchd` agents (`dev.panedeck.aooserver`, `dev.panedeck.audio-receiver`)
- `macos/run-mac-sonobus-receiver.sh` — headless SonoBus launcher reading `~/.config/panedeck/audio/secret`
- `windows/setup-audio-share.ps1` — configures VB-Cable unity gain, SonoBus sender profile, private-subnet firewall rules, and interactive Session-1 scheduled task
- `windows/audio-control.ps1` — PowerShell COM `IPolicyConfig` endpoint switcher + on-demand SonoBus toggle

## Usage

1. Install **SonoBus** on both hosts (and **VB-Audio Virtual Cable** on Windows).
2. Compile `aoo-lan-server.cpp` against your local AOO SDK and place the binary at `~/.local/bin/aoo-lan-server` (or `extras/lan-audio/aoo-lan-server` before running `setup-mac-audio-share.sh`).
3. Run `extras/lan-audio/macos/setup-mac-audio-share.sh` on macOS and `extras/lan-audio/windows/setup-audio-share.ps1` on Windows.
4. Enable the **Audio Bridge** module in PaneDeck settings (`modules.audio: true`).
