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
5. **Step-Up Remote & Power Control Gates:**
   Destructive host power actions (`sleep`, `reboot`, `shutdown`), host/module configuration changes (`PUT /api/config`), and remote desktop session creation (`POST /api/remote/sessions`) require an active 10-minute Step-Up confirmation on authenticated sessions. Instant session teardown (`DELETE /api/remote/sessions/:id` and `POST /api/remote/sessions/kill-all`) intentionally requires NO Step-Up so operators can terminate streams immediately in an emergency. Node agent `/power` and `/input/stream` endpoints are strictly opt-in (`--allow-power`, `--allow-input`) and off by default.
6. **Zero-Query-String WSS Ticket & Session-Bound Revocation:**
   WebSocket signaling (`/api/ws`, `/api/remote/signal`) unconditionally rejects `?token=` and `?ticket=` query parameters (`410 query_token_removed`) so credentials never leak into reverse-proxy logs, browser history, or `Referer` headers. Remote signaling authenticates exclusively via first-frame JSON `{ "type": "auth", "ticket": "..." }` using single-use, 30-second, session-bound (`sid`) tickets (`128`-bit entropy). Session logout, revocation, eviction, or bearer token rotation immediately terminates all bound remote sessions (`4401`) and enforces a `15m` idle timeout, `2m` background pause cap, and `4h` hard cap.
7. **Coturn Default-Deny SSRF & Outbound Redirect Defense:**
   When WebRTC TURN relay is enabled, Coturn ships with default-deny peer ACLs (`denied-peer-ip=0.0.0.0-255.255.255.255`, `denied-peer-ip=::/0`) and only permits the explicitly configured streaming gateway IP (`allowed-peer-ip`), blocking TURN-based LAN scanning and cloud metadata (`169.254.169.254`) pivots. All Hub-to-agent HTTP requests enforce `redirect: "error"`, strict RFC1918/Tailscale/mDNS allowlists, and disallow loopback/metadata targets for WoL relay sidecars and wake probe ports.
8. **Explicit Clipboard & Zero OS Password Storage:**
   PaneDeck never stores, caches, or submits OS login passwords or unlock credentials (users unlock remote lock screens interactively over the encrypted remote stream). Clipboard synchronization is strictly explicit user-initiated push/pull (`1 MiB` cap), never silently auto-synced on focus, and sensitive fields (`ticket`, `clipboard`, `sdp`, `icePwd`, `turnSecret`, `hmac`) are redacted from logs and audit trails.

## Reporting a Vulnerability

Please open a private security advisory on GitHub or report details responsibly without publishing live credentials or network topology. We aim to acknowledge reports within 48 hours.
