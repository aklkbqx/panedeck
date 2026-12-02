# PaneDeck Architecture

PaneDeck is structured as three cleanly decoupled layers communicating over strict IPC and authenticated local/LAN protocols.

## 1. Web Console & Remote PWA (`web/`)

- **Stack:** React 19, Vite, Tailwind CSS v4, `motion` v14, HeroUI v3 (React Aria primitives).
- **State & Realtime:** Server-Sent Events (`/api/events`) and WebSocket updates with optimistic slider coalescing, `en` / `th` internationalization, PWA quick shortcuts (`manifest.json`), and isolated 1 Hz telemetry stores.
- **Mobile Remote Viewport:** Trackpad and Direct-Touch modes (`<=120Hz` binary frames), 32:9 virtual display auto-fit + region pills, iOS `visualViewport` keyboard docking + `input[16px]` IME capture, and a same-origin WebCodecs `OffscreenCanvas` worker (`WebGPU` → `WebGL2` → `Canvas2D`) with zero `blob:` workers.
- **Zero-Trust Pairing:** Supports FIDO2 WebAuthn Passkeys, one-time `#pair=` URL fragments, Step-Up confirmation (`{ reason, targetLabel }`), and first-frame WSS auth tickets (`WS /api/remote/signal` — zero tokens/tickets in URL query strings).

## 2. Control Plane API (`backend/src/`)

- **Runtime:** Bun + Elysia HTTP/SSE/WS server (`HOST=127.0.0.1`, `PORT=3190` by default; `PANEDECK_RUNTIME_MODE=hub` for headless 24/7 Docker/LAN hubs).
- **XDG / OS Configuration (`config.ts`):** Stores user configuration outside the repository at `~/.config/panedeck/config.json` (POSIX) or `%APPDATA%\PaneDeck\config.json` (Windows) with atomic `0600` writes and automatic migration from legacy in-repo configs.
- **Auth & SSRF Defense (`auth.ts`, `config-sanitize.ts`, `remote/`):** Constant-time token comparison, Step-Up confirmation on sensitive mutations/power/remote creation, hardened `autoUnlockLan` anti-bypass, strict `Host`/`Origin` allowlists, strict `redirect: "error"` outbound fetches, and fail-closed RFC1918 / `100.64.0.0/10` validation.
- **Multi-Host WoL, Power & Remote Orchestration (`hosts/`, `remote/`):** 3-tier WoL chain + Wake-and-Wait FSM (`power-manager.ts`), ephemeral Coturn HMAC-SHA1 credential minting (`turnserver.conf.example`), single-use SHA-256 session tickets, optional physical monitor DDC `0x10` dimming during virtual-display streams (`dimPhysicalMonitor`), and pluggable adapters (`apollo-webrtc`, `sunshine-webrtc`, `guacd-rdp-vnc`, `ironrdp-sidecar`, `touchpad-only`, `ipkvm`).
- **Community Profile Engine (`profiles/`):** 4-tier matching (EDID PNP + Product Code, Model Name, `0xF3` Capabilities synthesis, Generic MCCS baseline) with CC0-1.0 YAML profiles.
- **Pluggable Platform Adapters (`backend/src/platform/`):**
  - **macOS:** `IOUSB` hub detection, CoreAudio default output switching, `caffeinate` wake hold, `launchd` KVM lifecycle.
  - **Windows:** WMI/PnP USB enumeration, PowerShell COM `IPolicyConfig` audio switching, `schtasks` KVM control, PowerShell/Rust Peer Relay support.
  - **Linux:** sysfs USB hub inspection, PipeWire (`wpctl`) / PulseAudio (`pactl`), `systemd-inhibit` wake hold, `systemd --user` KVM lifecycle.

## 3. Native Hardware Worker (`backend/native/panedeck-hw/`)

- **Zero-Dependency Rust Binary:** Persistent JSON-line stdin/stdout worker plus built-in HTTP+mDNS LAN Peer Relay (`panedeck-hw relay`) and lightweight Layer-2 WoL micro-relay (`panedeck-hw relay --wol-only`), with opt-in `--allow-power` and `--allow-input` flags (`2s` deadman `release-all`).
- **Safety Hard Blocklist:** Enforces an unconditional factory-reset VCP blocklist (`0x04`, `0x05`, `0x06`, `0x08`, `0x0A`, `0xB0`) before touching any I2C, DXVA2, or USB-HID driver — with zero override flags or raw frame escapes.
- **Backends:**
  - macOS Apple Silicon: `IOAVService` & CoreGraphics gamma/mirror/HID (`macos_shim.c`) + USB-HID Apple Studio Display backlight + CoreAudio helper.
  - macOS Intel: `IOI2CInterface` (`macos_shim.c`).
  - Windows: `dxva2.dll` DDC/CI + Registry EDID (`EDD_GET_DEVICE_INTERFACE_NAME`) + GDI gamma ramp + Win32 `SendInput`.
  - Linux: `/dev/i2c-*` + DRM connector/EDID + `/sys/class/backlight` + `/dev/uinput` + `ddcutil` CLI fallback.
  - Network: Validated UDP Wake-on-LAN magic packets (`panedeck-hw wol`) and pure-Rust `_panedeck-peer._tcp.local.` mDNS discovery.
