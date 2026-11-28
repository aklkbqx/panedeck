# PaneDeck Architecture

PaneDeck is structured as three cleanly decoupled layers communicating over strict IPC and authenticated local/LAN protocols.

## 1. Web Console (`web/`)

- **Stack:** React 19, Vite, Tailwind CSS v4, `motion` v14, Radix primitives.
- **State & Realtime:** Server-Sent Events (`/api/events`) with optimistic slider coalescing and `en` / `th` internationalization.
- **Zero-Trust Pairing:** Supports FIDO2 WebAuthn Passkeys, one-time `#pair=` URL fragments, and 60s launch tickets (`?ticket=`).

## 2. Control Plane API (`backend/src/`)

- **Runtime:** Bun + Elysia HTTP/SSE server (`HOST=127.0.0.1`, `PORT=3190` by default).
- **XDG / OS Configuration (`config.ts`):** Stores user configuration outside the repository at `~/.config/panedeck/config.json` (POSIX) or `%APPDATA%\PaneDeck\config.json` (Windows) with atomic `0600` writes and automatic migration from legacy in-repo configs.
- **Auth & SSRF Defense (`auth.ts`, `config.ts`):** Constant-time token comparison, Step-Up confirmation on sensitive mutations, strict `Host`/`Origin` allowlists, and fail-closed private-LAN peer URL validation.
- **Community Profile Engine (`profiles/`):** 4-tier matching (EDID PNP + Product Code, Model Name, `0xF3` Capabilities synthesis, Generic MCCS baseline) with CC0-1.0 YAML profiles.
- **Pluggable Platform Adapters (`backend/src/platform/`):**
  - **macOS:** `IOUSB` hub detection, CoreAudio default output switching, `caffeinate` wake hold, `launchd` KVM lifecycle.
  - **Windows:** WMI/PnP USB enumeration, PowerShell COM `IPolicyConfig` audio switching, `schtasks` KVM control, PowerShell/Rust Peer Relay support.
  - **Linux:** sysfs USB hub inspection, PipeWire (`wpctl`) / PulseAudio (`pactl`), `systemd-inhibit` wake hold, `systemd --user` KVM lifecycle.

## 3. Native Hardware Worker (`backend/native/panedeck-hw/`)

- **Zero-Dependency Rust Binary:** Persistent JSON-line stdin/stdout worker plus built-in HTTP+mDNS LAN Peer Relay (`panedeck-hw relay`).
- **Safety Hard Blocklist:** Enforces an unconditional factory-reset VCP blocklist (`0x04`, `0x05`, `0x06`, `0x08`, `0x0A`, `0xB0`) before touching any I2C, DXVA2, or USB-HID driver — with zero override flags or raw frame escapes.
- **Backends:**
  - macOS Apple Silicon: `IOAVService` & CoreGraphics gamma/mirror (`macos_shim.c`) + USB-HID Apple Studio Display backlight + CoreAudio helper.
  - macOS Intel: `IOI2CInterface` (`macos_shim.c`).
  - Windows: `dxva2.dll` DDC/CI + Registry EDID (`EDD_GET_DEVICE_INTERFACE_NAME`) + GDI gamma ramp.
  - Linux: `/dev/i2c-*` + DRM connector/EDID + `/sys/class/backlight` + `ddcutil` CLI fallback.
  - Network: Native UDP Wake-on-LAN magic packets (`panedeck-hw wol`) and pure-Rust `_panedeck-peer._tcp.local.` mDNS discovery.
