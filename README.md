# PaneDeck

**Universal open-source display, Split PBP, cross-screen KVM, and modular workstation console.**

> Website & Docs: **[panedeck.aklkbqx.com](https://panedeck.aklkbqx.com/)** · Browser Simulator: **[panedeck.aklkbqx.com/demo/](https://panedeck.aklkbqx.com/demo/)**

![PaneDeck 2-Pane TUI Preview](docs/assets/panedeck-tui-preview.svg)

PaneDeck turns single-host or multi-host desks (macOS Apple Silicon/Intel, Windows 10/11, Linux X11/Wayland, plus mobile/tablet LAN remotes) into a studio console — replacing clunky joystick OSDs with 1-click mode switching, multi-monitor sliders with software dimming fallback, a `1.8 MB` Rust CLI + 2-pane TUI, a zero-dependency Rust Peer Relay (`mDNS`), and safe CC0 YAML monitor profiles.

## Highlights

- **Rust CLI & Interactive 2-Pane TUI (`panedeck-cli`):** Obsidian × Braun `ratatui` dashboard (`panedeck`), `--json` & `--dry-run` automation flags, `NO_COLOR`/non-TTY tables, shell completions (`bash`/`zsh`/`fish`), terminal QR pairing, and automatic Dual Transport (attaches over HTTP+SSE when the daemon runs, or calls `panedeck-hw` directly in-process).
- **Unified Zero-Dependency Rust Engine (`panedeck-hw v3.5`):** Native transports for Apple Silicon (`IOAVService`), Intel Mac (`IOI2CInterface`), Windows (`dxva2.dll` + Registry EDID + GDI gamma), and Linux (`/dev/i2c-*` + DRM EDID + `/sys/class/backlight` + `ddcutil` fallback), enforcing an unconditional **VCP factory-reset hard blocklist (`0x04–0x0A, 0xB0`)**.
- **True Multi-Monitor & Software Fallback:** Per-bus `--service` isolation, optional **Sync All Brightness**, and automatic calibrated gamma dimming when DDC/CI is unavailable.
- **Modular Opt-In Desk Architecture (`Config v2` + `PlatformAdapter`):** Enable only what you need (`Split PBP`, `Deskflow` / `Input Leap` / `Hardware USB KVM`, `Native OS Audio Switcher`, or optional `extras/lan-audio/`), with config isolated at `~/.config/panedeck/config.json` (`%APPDATA%\PaneDeck\config.json` on Windows).
- **14 CC0-1.0 Community Profiles & Diff Recorder:** Verified specs for Philips Brilliance 499P9H and VESA MCCS v2.2a alongside starter templates for Dell UltraSharp, Samsung Odyssey, LG UltraFine/OLED, Apple Studio Display, ASUS ProArt, BenQ DesignVue, MSI QD-OLED, and GIGABYTE KVM.

![PaneDeck Three-Layer Architecture](docs/assets/panedeck-architecture.svg)

## Quick Start (< 60 Seconds)

Try immediately in your browser at **[panedeck.aklkbqx.com/demo/](https://panedeck.aklkbqx.com/demo/)** or locally with zero external monitors attached:

```bash
bun install
bun run demo         # opens simulated workstation on http://127.0.0.1:3190
```

Build and launch on real hardware:

```bash
bun install
bun run build        # compiles panedeck-hw, panedeck Rust CLI/TUI + Web UI
bun run start        # binds 127.0.0.1:3190 by default
```

## Rust CLI & TUI Commands

```bash
panedeck                                # interactive 2-pane TUI dashboard
panedeck status [--full] [--json]       # system, display, DDC, KVM & peer summary
panedeck mode split                     # switch primary | split | secondary
panedeck brightness +10 --service 0     # adjust DDC/CI brightness (+/- or 0..100)
panedeck input dp                       # switch monitor input (dp|usbc|hdmi1|hdmi2)
panedeck kvm swap                       # swap PBP left/right sides + KVM edge
panedeck pair                           # scannable terminal QR + 60-bit code
panedeck doctor                         # verify daemon, panedeck-hw, config & perms
panedeck completion zsh > _panedeck     # shell completions
```

## Documentation & Quality Checks

- [Public Docs & Guides](https://panedeck.aklkbqx.com/docs/)
- [Installation & Peer Setup Guide](docs/INSTALL.md)
- [Cross-OS Hardware Compatibility Matrix](docs/COMPATIBILITY.md)
- [Architecture](docs/ARCHITECTURE.md) & [Roadmap](docs/ROADMAP.md)
- [Contributing & Adding Monitor Profiles](CONTRIBUTING.md)
- [Security Architecture & Reporting](SECURITY.md)

Run the full verification suite:

```bash
bun run validate:profiles   # validate all CC0-1.0 YAML profiles + blocklist
bun run qa                  # typecheck, Bun tests, Rust workspace tests, i18n parity & leak scan
```

## Licensing

- **Core (`backend/`, `web/`, `backend/native/panedeck-hw/`, `backend/native/panedeck-cli/`):** [MIT License](LICENSE)
- **Community Monitor Profiles (`profiles/**/*.yaml`):** [CC0 1.0 Public Domain](profiles/LICENSE)
- External GPL/optional tools (Deskflow, Input Leap, SonoBus, `ddcutil`) run strictly out-of-process over OS IPC boundaries.
