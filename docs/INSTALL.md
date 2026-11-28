# Installation Guide

PaneDeck runs locally on macOS, Windows 10/11, and Linux with zero cloud dependencies.

## Quick Evaluation (No Monitor Required)

```bash
git clone https://github.com/aklkbqx/panedeck.git
cd panedeck
bun install
bun run demo
```

Open `http://127.0.0.1:3190` in any browser to test multi-monitor switching, Split PBP, software dimming, VCP diff capture, and settings safely.

## Building From Source

### Prerequisites
- **Bun** `>= 1.2`
- **Rust toolchain** (`cargo`) — compiles `panedeck-hw` (`0` external crates)
- **macOS only:** Xcode Command Line Tools (`clang`) for Apple Silicon/Intel `IOKit` C shim linkage

### Build & Start

```bash
bun install
bun run build          # builds native worker + Web UI
bun run start          # binds 127.0.0.1:3190
```

Verify transport and permissions at any time:

```bash
bun run doctor
```

## Linux Permissions (DDC/CI over `/dev/i2c-*`)

External monitors on Linux require user access to I2C buses:

```bash
sudo cp packaging/linux/99-panedeck-ddc.rules /etc/udev/rules.d/
sudo usermod -aG i2c "$USER"
sudo udevadm control --reload-rules && sudo udevadm trigger
```

Log out and back in for group membership to take effect, then verify with `bun run --cwd backend src/cli.ts udev`.

## Background Service Setup

Preview the native user service definition safely (`launchd` on macOS, `systemd --user` on Linux, Scheduled Task on Windows):

```bash
bun run --cwd backend src/cli.ts service status --dry-run
bun run --cwd backend src/cli.ts service install
```

## Peer Relay on a Secondary Workstation

On any Windows, macOS, or Linux peer workstation, start the lightweight Rust peer relay (`~3 MB` RSS):

```bash
panedeck-hw-bin relay --port 3850 --pair
```

Paste the displayed token and select the discovered LAN peer under **Settings → Peer DDC Relay → Scan LAN Peers**.
