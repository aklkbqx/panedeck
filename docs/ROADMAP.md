# PaneDeck Roadmap

PaneDeck is an open-source (MIT core + CC0-1.0 monitor profiles) universal display, Split PBP, and desk-automation console.

## Completed Milestones (v3.5)

- **Zero-Dependency Rust Worker (`panedeck-hw`):** Persistent JSON-line IPC worker for macOS, Windows, and Linux with unconditional VCP factory-reset hard blocklist (`0x04..0x0A, 0xB0`), checksum validation, and native UDP WOL.
- **Cross-OS Platform Adapters:** Unified macOS, Windows, and Linux support for USB hub `VID:PID` detection, native OS audio output switching, and Deskflow/Input Leap lifecycle management.
- **LAN Peer Relay & mDNS:** ~3 MB RSS Rust relay (`panedeck-hw relay`) with 256-bit `X-Relay-Token` constant-time auth and `_panedeck-peer._tcp.local.` discovery.
- **Community YAML Profiles & Diff Recorder:** CC0-1.0 monitor profiles plus read-only VCP Teach-Mode diff recorder.

## Active Engineering Roadmap

- **Native Rust CLI & Terminal Console (`panedeck-cli`):** split-pane interactive terminal console (`ratatui` + `crossterm`) alongside scriptable subcommands (`status`, `mode`, `vcp`, `brightness`, `displays`, `doctor`, `pair`, `relay`, `open`, `daemon`), dual HTTP/in-process transport, and shell completions.
- **Verified Monitor Hardware Matrix & Profiles:** Strict `verified: true` hardware-confirmed registry vs. community templates across 32:9, 21:9 5K2K, and 16:9 4K monitors.
- **Public Documentation & Browser Simulator (`panedeck.aklkbqx.com`):** Full EN/TH Astro + Starlight docs, hardware profile directory, `/llms.txt`, and static zero-backend interactive simulator.
- **Packaging & Checksums:** Self-contained `bin/panedeck` + `libexec/panedeck/` release tarballs/zips across macOS arm64, Linux x86_64/arm64, and Windows x64.
