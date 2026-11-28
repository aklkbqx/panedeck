# Changelog

All notable changes to PaneDeck are documented in this file.

## v3.5.0 — Open-Source Packaging, Interactive Demo & Profile Ecosystem (M4)
- **Interactive Simulator (`bun run demo` / `--demo`):** Ephemeral 2-monitor (`5120×1440` + `3840×2160`) + Built-in software dimming + PBP + KVM/Audio sandbox requiring zero physical monitors.
- **Standalone Bundling & Service Tooling:** Added `scripts/package-standalone.ts`, `panedeck service <install|status|uninstall>`, `panedeck udev`, `panedeck pin set`, plus Linux (`udev` + `systemd --user`), Homebrew, and WinGet templates under `packaging/`.
- **Expanded CC0-1.0 Monitor Profiles (14 Total):** Added Dell U2723QE / U3425WE, LG 32UQ850 / 45GS95QE, ASUS ProArt PA279CRV, BenQ PD3220U, MSI MPG 321URX, and GIGABYTE M32U alongside `scripts/validate-profiles.ts` and UI GitHub contribution links.
- **Full Open-Source Docs:** Added `CONTRIBUTING.md`, `SECURITY.md`, `docs/INSTALL.md`, `docs/COMPATIBILITY.md`, and refreshed `README.md`.

## v3.4.0 — Unified Rust Peer Relay & mDNS Auto-Discovery (M3)
- Embedded stdlib TCP/HTTP peer agent (`panedeck-hw relay`) with constant-time `X-Relay-Token`, private-LAN CIDR guard, and hard VCP blocklist.
- Added zero-dependency mDNS `_panedeck-peer._tcp.local.` broadcaster/scanner (`panedeck-hw discover`), `GET /api/peers/discover`, `POST /api/peers/pair`, and LAN peer quick-fill UI.

## v3.3.0 — Config v2, Cross-OS PlatformAdapter & Modular Bridges (M2)
- Schema v2 config with lossless automatic v1 → v2 migration (`modules`, `usbHubBinding`, `displays`, `hosts`, `scenes`).
- Cross-OS `PlatformAdapter` (`darwin`, `win32`, `linux`) supporting PipeWire (`wpctl`) / PulseAudio (`pactl`), sysfs/PnP/IOUSB `VID:PID` hub learning, and Deskflow + Input Leap + Hardware USB KVM modes.

## v3.2.0 — Universal Multi-OS Display Core & Multi-Monitor (M1)
- Consolidated Apple Silicon `IOAVService`, Intel `IOI2CInterface`, Windows `dxva2.dll`/GDI, and Linux `/dev/i2c-*` + DRM + `ddcutil` fallback + software gamma into unified zero-dependency Rust worker `panedeck-hw`.
- Pure-Rust VESA EDID 1.4 decoder, multi-monitor header switcher, brightness sync, and dynamic PBP split detection.
