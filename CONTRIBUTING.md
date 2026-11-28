# Contributing to PaneDeck

Thank you for helping make PaneDeck work seamlessly across every monitor, OS, and desk setup!

## Dual Licensing

- **Core software** (`backend/`, `web/`, `backend/native/panedeck-hw/`): **MIT License** ([LICENSE](LICENSE))
- **Community monitor profiles** (`profiles/**/*.yaml`): **CC0 1.0 Universal Public Domain** ([profiles/LICENSE](profiles/LICENSE))

By opening a pull request or submitting a monitor YAML profile, you agree that core code contributions are licensed under MIT and monitor profiles under CC0-1.0.

## Contributing a Monitor Profile (`profiles/`)

1. Open PaneDeck → **VCP Inspector** and click **Capture A** before toggling the OSD setting (e.g., Split PBP or USB switch).
2. Enable the feature using your monitor's physical OSD, then click **Diff B**.
3. Export the sanitized YAML (`.yaml`) or click **Contribute on GitHub** in the Inspector.
4. Place the file at `profiles/<vendor>/<model>.yaml` and validate locally:

```bash
bun run validate:profiles
```

Never add factory-reset VCP codes (`0x04, 0x05, 0x06, 0x08, 0x0A, 0xB0`) or personal IPs/tokens to profile files.

## Development & QA Gates

PaneDeck ships a built-in interactive simulator (`--demo`) so you can develop UI and API features with zero external monitor attached:

```bash
bun install
bun run demo          # launches simulated 2-monitor + PBP + KVM workspace on 127.0.0.1:3190
bun run qa            # typecheck, bun tests, cargo tests, profile validation, i18n parity & sanitization
```
