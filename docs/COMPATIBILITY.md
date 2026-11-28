# Cross-OS Hardware & Feature Compatibility

PaneDeck uses a zero-dependency Rust hardware library (`panedeck-hw`), a fast Rust CLI/TUI (`panedeck-cli`), and pluggable OS adapters so core features work cleanly across desktop platforms.

## Display & Brightness Control

| Feature | macOS (Apple Silicon) | macOS (Intel) | Windows 10 / 11 | Linux (X11 / Wayland) |
| --- | --- | --- | --- | --- |
| External DDC/CI VCP (`0x10`–`0xFF`) | Native `IOAVService` (**Verified**) | Native `IOI2CInterface` (**Beta**) | Native `dxva2.dll` + Registry EDID (**Verified unit/relay**) | `/dev/i2c-*` + `ddcutil` CLI fallback (**Beta**) |
| Laptop Built-in Panel | CoreGraphics Gamma | CoreGraphics Gamma | `SetDeviceGammaRamp` | `/sys/class/backlight/*` + Gamma |
| Software Dimming Fallback | Yes (`gamma-set`) | Yes (`gamma-set`) | Yes (`SetDeviceGammaRamp`) | Yes (`xrandr` / gamma) |
| EDID 1.4 PNP + Product Match | Yes | Yes | Yes (Registry EDID) | Yes (`/sys/class/drm/*/edid`) |
| Multi-Monitor Isolation (`--service N`) | Yes | Yes | Yes | Yes |

## Peripherals, KVM & Audio Bridges (Opt-In Modules)

| Capability | macOS | Windows 10 / 11 | Linux |
| --- | --- | --- | --- |
| USB Hub `VID:PID` Learning | `ioreg -p IOUSB` | PnP `VID_xxxx&PID_yyyy` | `/sys/bus/usb/devices` sysfs |
| Wake Assertion Hold | `caffeinate -u -d` | `SetThreadExecutionState` | `systemd-inhibit` |
| Native OS Audio Switching | CoreAudio (system switcher) | PowerShell COM `IPolicyConfig` | PipeWire (`wpctl`) / PulseAudio (`pactl`) |
| Software KVM Integration | Deskflow / Input Leap (`launchd`) | Deskflow / Input Leap (`schtasks`) | Deskflow / Input Leap (`systemd --user`) |
| Background LAN Peer Relay | `panedeck-hw relay` + mDNS | `panedeck-hw relay` + mDNS | `panedeck-hw relay` + mDNS |

> Optional 48 kHz LAN Audio Bridge (`SonoBus` + `VB-Cable` + `aoo-lan-server`) is isolated in [`extras/lan-audio/`](../extras/lan-audio/README.md).

## Community Profiles (`profiles/` — Verified vs Starter Templates)

- **Hardware-Verified (`verified: true`):**
  - `philips/499p9h.yaml` — Philips Brilliance 499P9H (49" 32:9, full Split PBP `0xA5=512`, Swap `0xF6=1`, USB-C bounce verified)
  - `generic/mccs-baseline.yaml` — Universal VESA MCCS v2.2a Baseline (`0x10`, `0x12`, `0x60`, `0x62`, `0x8D`)
- **Starter Community Templates (`verified: false`):**
  12 CC0-1.0 templates covering Dell UltraSharp (`U2723QE`, `U3425WE`, `U4025QW`), Samsung Odyssey `G9`, LG (`OLED C4 webOS`, `UltraFine 32UQ850`, `UltraGear 45GS95QE`), Apple Studio Display, ASUS ProArt `PA279CRV`, BenQ `PD3220U`, MSI `MPG 321URX`, and GIGABYTE `M32U`. Any VESA MCCS v2.x display also works via automatic Tier-4 `0xF3` synthesis, and you can promote a model via safe Tier-1 VCP diff recording.
