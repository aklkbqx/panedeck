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

## Peer Relay on a Secondary Workstation

On any Windows, macOS, or Linux peer workstation, start the lightweight Rust peer relay (`~3 MB` RSS):

```bash
panedeck-hw relay --port 3850 --pair
```

Paste the displayed token and select the discovered LAN peer under **Settings → Peer DDC Relay → Scan LAN Peers**.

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
