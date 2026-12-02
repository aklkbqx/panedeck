# PaneDeck

**Control external monitors, Split PBP layouts, cross-screen KVM, USB routing, and host audio from your terminal or browser.**

Replaces joystick monitor OSDs with native OS DDC/CI transports on macOS (Apple Silicon & Intel), Windows 10/11, and Linux, a `1.8 MB` Rust CLI + 2-pane TUI, a LAN Web Console paired via single-use 60-bit QR codes, and a zero-dependency Rust Peer Relay.

[![Release](https://img.shields.io/github/v/release/aklkbqx/panedeck?color=CAA278&label=Release&style=flat-square)](https://github.com/aklkbqx/panedeck/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-7BB395.svg?style=flat-square)](LICENSE)
[![Profiles: CC0-1.0](https://img.shields.io/badge/Profiles-CC0--1.0-80A6C8.svg?style=flat-square)](profiles/LICENSE)
[![Website](https://img.shields.io/badge/Website-panedeck.aklkbqx.com-384052?style=flat-square)](https://panedeck.aklkbqx.com/)

[Website](https://panedeck.aklkbqx.com/) · [Live Browser Demo](https://panedeck.aklkbqx.com/demo/) · [Install Guide](docs/INSTALL.md) · [CLI & TUI Docs](https://panedeck.aklkbqx.com/docs/cli/) · [Supported Monitors](docs/COMPATIBILITY.md)

![PaneDeck terminal TUI switching modes and inspecting VCP registers](docs/assets/tui.gif)

## What it does

- **Native OS DDC/CI transports with zero root/kexts:** Talks directly to `IOAVService` / `IOI2CInterface` on macOS, `dxva2.dll` + Registry EDID on Windows, and `/dev/i2c-*` + DRM sysfs (with `ddcutil` fallback) on Linux.
- **Safety-first VCP guardrails:** Unconditionally blocks writes to factory-reset MCCS registers (`0x04–0x0A`, `0xB0`) before hitting the display bus, both locally and over peer relays.
- **Single binary CLI + 2-pane TUI (`panedeck`):** Attaches over HTTP+SSE when the daemon is running, or falls back directly to in-process `panedeck-hw` when the daemon is stopped (`--json`, `--dry-run`, `NO_COLOR`, `--sim`).
- **Multi-monitor & Split PBP workstation orchestration:** Coordinates per-bus brightness/contrast/volume, **Sync All Brightness**, calibrated gamma fallback for built-in panels, hardware PBP split presets, USB-C hub bounce, Deskflow / Input Leap KVM, and host audio output.
- **3-Tier Wake-on-LAN & Multi-Host Power:** Dispatches magic packets via an awake LAN peer relay, dedicated L2 micro-relay (`panedeck-hw relay --wol-only`), or native Hub UDP broadcast (`RFC1918` directed broadcast / `255.255.255.255`), tracks Wake-and-Wait stages over SSE (`sending_magic` → `probing_network` → `agent_ready` → `remote_ready`), and provides Step-Up-protected `lock`, `sleep`, `reboot`, and `shutdown`.
- **Mobile-First Web Remote Control & Touchpad:** Supports pluggable streaming (`apollo-webrtc`, `sunshine-webrtc`, `guacd-rdp-vnc`, `ironrdp-sidecar`, `touchpad-only`, `ipkvm`), Virtual Display auto-fit + 32:9 region jump pills, Trackpad & Direct-Touch modes with magnifying loupe, zero-copy WebCodecs `OffscreenCanvas` fallback (`WSS`), explicit `64 KB` UTF-8 clipboard sync, and optional physical monitor dimming (`0x10 → 0%`).
- **LAN Web Console & Peer Relay:** Pairs mobile or secondary workstation browsers via 60-bit single-use QR codes (`panedeck pair`) + WebAuthn Passkeys, and discovers secondary desktop relays over `_panedeck-peer._tcp.local.` mDNS.

## Web Console & Browser Demo

Try the console directly in your browser without attaching hardware at **[panedeck.aklkbqx.com/demo/](https://panedeck.aklkbqx.com/demo/)**:

![PaneDeck Web Console in Split PBP 50:50 mode](docs/assets/console.png)

## Install

### macOS (Homebrew)

```bash
brew install aklkbqx/panedeck/panedeck
```

### Windows (WinGet)

```powershell
winget install PaneDeck.PaneDeck
```

### Linux & Prebuilt Archives

Download a release tarball from [GitHub Releases](https://github.com/aklkbqx/panedeck/releases), extract it, and place `bin/panedeck` on your `PATH`. Linux external-monitor users also need `i2c` udev access (`panedeck udev`).

### Run From Source

Try the browser simulator locally with zero external monitors:

```bash
git clone https://github.com/aklkbqx/panedeck.git
cd panedeck
bun install
bun run demo          # simulated 2-monitor + PBP console on http://127.0.0.1:3190
```

Or compile the full native toolchain (`panedeck-hw`, `panedeck` CLI/TUI, Web UI) and start the local server:

```bash
bun install
bun run build
bun run start         # binds 127.0.0.1:3190
```

Full platform setup details (`launchd`, `systemd --user`, Scheduled Task, Linux udev rules, and Peer Relay setup) live in [docs/INSTALL.md](docs/INSTALL.md).

## CLI & TUI

Open Terminal on the workstation running PaneDeck:

```bash
panedeck              # interactive 2-pane TUI dashboard
panedeck open         # sign in and open Web Console in your browser
panedeck pair         # print 12-char pairing code & scannable QR for phone/tablet
panedeck doctor       # verify daemon, panedeck-hw, config paths, and OS permissions
```

Scriptable monitor and KVM commands:

```bash
panedeck status [--full] [--json]       # display, DDC, KVM, audio & peer status
panedeck displays                       # list active displays, EDID & transports
panedeck mode split                     # switch primary | split | secondary
panedeck brightness +10 --service 0     # adjust DDC/CI brightness (+/- or 0..100)
panedeck input dp                       # switch monitor input (dp|usbc|hdmi1|hdmi2)
panedeck kvm swap                       # swap PBP left/right hosts and KVM layout
panedeck vcp dump --service 0           # inspect safe VCP registers
panedeck wake peer [--wait]             # wake host via 3-tier WoL + monitor probes
panedeck power peer lock                # send lock | sleep | reboot | shutdown
panedeck remote status                  # view hosts, WoL readiness & active streams
panedeck remote kill-all                # immediately terminate all remote sessions
panedeck completion zsh > _panedeck     # shell completions (bash, zsh, fish, pwsh)
```

![PaneDeck CLI commands and factory-reset VCP safety guard](docs/assets/cli.gif)

## Architecture

```mermaid
flowchart LR
  UI["Web Console (React 19 + Passkeys)"] -->|HTTP + SSE| API["Bun + Elysia Daemon (127.0.0.1:3190)"]
  CLI["Rust CLI / 2-Pane TUI (panedeck)"] -->|HTTP + SSE| API
  CLI -.->|Direct Fallback| HW["panedeck-hw (0-dep Rust)"]
  API -->|"IPC / Blocklist (0x04-0x0A, 0xB0)"| HW
  API -->|mDNS + Token| RELAY["Peer Workstation (panedeck-hw relay)"]
  API -->|3-Tier WoL + Power| HOST["Hosts (Agent / --wol-only)"]
  UI <-->|"WSS /api/remote/signal + WebRTC"| GW["Out-of-Process Remote Gateway"]
  HW -->|"IOAVService / IOI2C / dxva2 / i2c-dev"| MON["Monitors + CC0 Profiles"]
  RELAY --> MON
```

## Documentation & Verification

- [Installation & Service Setup](docs/INSTALL.md) & [Self-Hosting Examples](docs/examples/docker-compose.hub.yml)
- [Hardware Compatibility & Monitor Profiles](docs/COMPATIBILITY.md)
- [Architecture Overview](docs/ARCHITECTURE.md) & [Roadmap](docs/ROADMAP.md)
- [Contributing Monitor Profiles](CONTRIBUTING.md) & [Security Policy](SECURITY.md)

Run verification checks:

```bash
bun run validate:profiles   # validate all 14 CC0-1.0 monitor profiles & blocklist
bun run qa                  # typecheck, Bun tests, Rust workspace tests, i18n & leak scan
```

## Licensing

- **Core (`backend/`, `web/`, `backend/native/panedeck-hw/`, `backend/native/panedeck-cli/`):** [MIT License](LICENSE)
- **Community Monitor Profiles (`profiles/**/*.yaml`):** [CC0 1.0 Public Domain](profiles/LICENSE)
- External GPL/optional tools (Deskflow, Input Leap, SonoBus, `ddcutil`) run strictly out-of-process over OS IPC boundaries.
