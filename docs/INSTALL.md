# Installation Guide

PaneDeck runs locally on macOS, Windows 10/11, and Linux with zero cloud dependencies.

## Install CLI & Standalone Bundle

### macOS (Homebrew)

```bash
brew install aklkbqx/panedeck/panedeck
```

### Windows (WinGet)

```powershell
winget install PaneDeck.PaneDeck
```

### Prebuilt Release Archives (macOS, Linux, Windows)

Download the archive for your platform from [GitHub Releases](https://github.com/aklkbqx/panedeck/releases), extract it, and place `bin/panedeck` on your `PATH`.

Verify transports, config, and OS permissions right after installing:

```bash
panedeck doctor
panedeck          # opens interactive 2-pane TUI
```

## Pairing & Opening the Web Console

On the workstation running PaneDeck, open Terminal and run:

```bash
panedeck open     # opens the authenticated Web Console on this machine
panedeck pair     # prints a scannable 12-char QR code for phone, tablet, or secondary PC
```

If you are running straight from a source checkout without `panedeck` on your `PATH`, `cd` into your cloned `panedeck` folder and run `bun run open` or `bun run pair` instead.

## Linux Permissions (DDC/CI over `/dev/i2c-*`)

External monitors on Linux require user access to I2C buses:

```bash
sudo cp packaging/linux/99-panedeck-ddc.rules /etc/udev/rules.d/
sudo usermod -aG i2c "$USER"
sudo udevadm control --reload-rules && sudo udevadm trigger
```

Log out and back in for group membership to take effect, then verify with `panedeck udev` and `panedeck doctor`.

## Background Service Setup

Preview and install the native user service (`launchd` on macOS, `systemd --user` on Linux, Scheduled Task on Windows):

```bash
panedeck service status --dry-run
panedeck service install
```

## Peer Relay & WoL Micro-Relay

On any Windows, macOS, or Linux peer workstation, start the lightweight Rust peer relay (`~3 MB` RSS):

```bash
panedeck-hw relay --port 3850 --pair
```

To allow remote input (`touchpad-only` or video remote input), opt-in desktop video streaming (`ffmpeg` + `/video/stream`), or host power actions (`lock` / `sleep` / `reboot` / `shutdown`) on that peer relay, pass opt-in flags:

```bash
# Node Agent (macOS / Linux / Bun):
PANEDECK_AGENT_ALLOW_POWER=1 PANEDECK_AGENT_ALLOW_INPUT=1 PANEDECK_AGENT_ALLOW_VIDEO=1 bun run backend/src/index.ts --agent --port 3850

# Windows Peer Relay (setup-peer-relay.ps1 / monitor-relay.ps1):
.\windows\setup-peer-relay.ps1 -AllowPower -AllowInput -AllowVideo

# Lightweight Rust WoL / input relay:
panedeck-hw relay --port 3850 --allow-power --allow-input --pair
```

If PaneDeck Hub runs inside Docker without host-network L2 broadcast, run a dedicated WoL micro-relay on a LAN host (`RFC1918` or `100.64.0.0/10`) and set `PANEDECK_WOL_RELAY_URL` + `PANEDECK_WOL_RELAY_TOKEN`:

```bash
panedeck-hw relay --port 3851 --wol-only --pair
```

Paste the displayed token and select the discovered LAN peer under **Settings → Peer DDC Relay → Scan LAN Peers**, or configure MAC/remote profiles under **Settings → Hosts, Power & Remote Desktop**.

## 24/7 Self-Hosting & Remote Sidecars (`docs/examples/`)

For always-on Hub deployments with external Web Remote (`apollo-webrtc`, `sunshine-webrtc`, `guacd-rdp-vnc`, `ironrdp-sidecar`, `touchpad-only`, `ipkvm`) over HTTPS/WSS or 5G Coturn relay:

- [docs/examples/docker-compose.hub.yml](examples/docker-compose.hub.yml) — Isolated bridge Hub (`PANEDECK_RUNTIME_MODE=hub`) + optional hardened Coturn sidecar
- [docs/examples/turnserver.conf.example](examples/turnserver.conf.example) — Ephemeral HMAC-SHA1 TURN config with default-deny IPv4/IPv6 SSRF filters
- [docs/examples/nginx-panedeck.conf.example](examples/nginx-panedeck.conf.example) — Nginx reverse proxy forwarding `/api/ws`, `/api/remote/signal`, and `/api/events`
- The Hub image enables the built-in out-of-process loopback Remote Video Gateway (`PANEDECK_MANAGED_GATEWAY=1` via `backend/src/hub-supervisor.ts`, `WSS-WebCodecs H.264`). For local/custom setups, run `bun run backend/src/index.ts --gateway --port 3860` and set `PANEDECK_REMOTE_GATEWAY_URL=http://127.0.0.1:3860` (`http://127.0.0.1:3860` or `unix:///...`) server-side; gateway URLs and OS passwords are never editable or stored in the browser UI.

Run `panedeck doctor` to inspect gateway status, host WoL readiness, active sessions, and OS permissions (Linux `/dev/uinput` / `i2c`, macOS Accessibility & Screen Recording, Windows Session-0 capture).

## Building From Source

### Prerequisites

- **Bun** `>= 1.2`
- **Rust toolchain** (`cargo`) — compiles `panedeck-hw` (`0` external crates) and `panedeck` CLI/TUI
- **macOS only:** Xcode Command Line Tools (`clang`) for Apple Silicon/Intel `IOKit` C shim linkage

### Try Simulator Without External Monitors

```bash
git clone https://github.com/aklkbqx/panedeck.git
cd panedeck
bun install
bun run demo
```

Open `http://127.0.0.1:3190` in any browser to test multi-monitor switching, Split PBP, software dimming, VCP diff capture, and settings safely.

### Full Local Build & Start

```bash
bun install
bun run build          # compiles panedeck-hw, panedeck CLI/TUI, and Web UI
bun run start          # binds 127.0.0.1:3190
```
