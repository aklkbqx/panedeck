import { describe, expect, it } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAuthManager } from "../src/auth";
import { classifyWebAuthnError } from "../../web/src/lib/webauthn-error";

describe("Passkey rpId filtering and WebAuthn error classification", () => {
  it("rejects authentication options with no_passkey_for_origin when enrolled keys belong to another rpId", async () => {
    const rootTmp = join(
      tmpdir(),
      `panedeck-passkey-rpid-${Date.now()}-${Math.random().toString(16).slice(2)}`
    );
    const configDir = join(rootTmp, "config");
    const stateDir = join(rootTmp, "state");
    mkdirSync(configDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });

    writeFileSync(
      join(configDir, "passkeys.json"),
      JSON.stringify({
        version: 1,
        credentials: [
          {
            id: "old-panedeck-cred",
            label: "Old Domain Passkey",
            rpId: "panedeck.example.test",
            publicKeyB64Url: "dGVzdA",
            counter: 0,
            transports: ["internal"],
            deviceType: "multiDevice",
            backedUp: true,
            createdAt: "2026-11-27T18:35:23.171Z",
          },
        ],
      }),
      "utf8"
    );

    const auth = createAuthManager({
      enabled: true,
      configDir,
      stateDir,
      publicOrigin: "https://rig.example.test",
      trustedProxies: ["127.0.0.1"],
    });

    const req = new Request("https://rig.example.test/api/auth/passkey/login/options", {
      method: "POST",
      headers: { host: "rig.example.test", "x-forwarded-proto": "https" },
    });
    const res = await auth.beginPasskeyAuthentication(req, "127.0.0.1", "login");
    expect(res).toEqual({
      ok: false,
      error: "no_passkey_for_origin",
      rpId: "rig.example.test",
    });
    expect(auth.listPasskeys()[0]?.rpId).toBe("panedeck.example.test");

    rmSync(rootTmp, { recursive: true, force: true });
  });

  it("keeps legacy passkeys without stored rpId eligible across origins until re-enrolled", async () => {
    const rootTmp = join(
      tmpdir(),
      `panedeck-passkey-legacy-${Date.now()}-${Math.random().toString(16).slice(2)}`
    );
    const configDir = join(rootTmp, "config");
    const stateDir = join(rootTmp, "state");
    mkdirSync(configDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });

    writeFileSync(
      join(configDir, "passkeys.json"),
      JSON.stringify({
        version: 1,
        credentials: [
          {
            id: "legacy-no-rpid",
            label: "Legacy Passkey",
            publicKeyB64Url: "dGVzdA",
            counter: 0,
            transports: ["internal"],
            deviceType: "multiDevice",
            backedUp: true,
            createdAt: "2026-11-27T18:35:23.171Z",
          },
        ],
      }),
      "utf8"
    );

    const auth = createAuthManager({
      enabled: true,
      configDir,
      stateDir,
      publicOrigin: "https://rig.example.test",
      trustedProxies: ["127.0.0.1"],
    });

    const req = new Request("https://rig.example.test/api/auth/passkey/login/options", {
      method: "POST",
      headers: { host: "rig.example.test", "x-forwarded-proto": "https" },
    });
    const res = await auth.beginPasskeyAuthentication(req, "127.0.0.1", "login");
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.options.rpId).toBe("rig.example.test");
      expect(res.options.allowCredentials?.map((c) => c.id)).toEqual(["legacy-no-rpid"]);
    }

    rmSync(rootTmp, { recursive: true, force: true });
  });

  it("classifies @simplewebauthn/browser v14 WebAuthnError causes accurately", () => {
    expect(
      classifyWebAuthnError({
        code: "ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY",
        name: "WebAuthnError",
        message: "The operation either timed out or was not allowed.",
        cause: { name: "NotAllowedError" },
      })
    ).toBe("cancelled_or_no_match");

    expect(
      classifyWebAuthnError({
        code: "ERROR_CEREMONY_ABORTED",
        name: "WebAuthnError",
        message: "Authentication ceremony was sent an abort signal",
      })
    ).toBe("cancelled_or_no_match");

    expect(
      classifyWebAuthnError({
        code: "ERROR_INVALID_DOMAIN",
        name: "WebAuthnError",
        message: "127.0.0.1 is an invalid domain",
        cause: { name: "SecurityError" },
      })
    ).toBe("domain_error");

    expect(
      classifyWebAuthnError({
        code: "ERROR_INVALID_RP_ID",
        name: "WebAuthnError",
        message: 'The RP ID "other.test" is invalid for this domain',
      })
    ).toBe("domain_error");

    expect(classifyWebAuthnError(new Error("Unexpected transport failure"))).toBe("unknown");
  });
});
