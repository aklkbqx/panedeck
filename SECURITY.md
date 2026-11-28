# Security Policy

PaneDeck is designed for 100% local LAN execution with zero external cloud relays or accounts.

## Security Architecture & Invariants

1. **VCP Factory-Reset Hard Blocklist:**
   Both the TypeScript server and the Rust hardware worker (`panedeck-hw`) unconditionally block writes to factory-reset MCCS registers (`0x04, 0x05, 0x06, 0x08, 0x0A, 0xB0`), including over `panedeck-hw relay`.
2. **Tiered Zero-Trust Authentication:**
   - **Localhost:** Direct loopback socket (`127.0.0.1`) with strict `Host` and proxy-header anti-spoofing checks.
   - **Home LAN:** 60-bit single-use QR pairing (`panedeck pair`), HTTP-only `SameSite=Strict` cookies, and CSRF double-submit tokens.
   - **Private Tunnel / HTTPS:** WebAuthn/FIDO2 Passkeys with user verification (`__Host-` cookies) and 10-minute Step-Up confirmation before security-sensitive changes.
3. **SSRF & Peer Relay Protection:**
   Peer relay URLs are restricted to loopback, RFC1918 LAN, RFC6598 CGNAT/Tailscale, Link-Local, and `.local` mDNS endpoints (`normalizeAllowedPeerUrl`). Both ends enforce constant-time `X-Relay-Token` comparison and source-IP CIDR filtering.
4. **No Unsolicited Wake-on-LAN:**
   Status polling uses passive TCP checks and never transmits WOL magic packets unless explicitly triggered by the user.

## Reporting a Vulnerability

Please open a private security advisory on GitHub or report details responsibly without publishing live credentials or network topology. We aim to acknowledge reports within 48 hours.
