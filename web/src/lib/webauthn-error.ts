export type WebAuthnErrorKind = "cancelled_or_no_match" | "domain_error" | "unknown";

/**
 * Classify WebAuthn browser errors across `@simplewebauthn/browser` v14
 * (`WebAuthnError` wraps DOMException `NotAllowedError` / `SecurityError` in `.cause`).
 */
export function classifyWebAuthnError(err: unknown): WebAuthnErrorKind {
  const rec = err as { code?: unknown; name?: unknown; cause?: { name?: unknown } } | null;
  const code = typeof rec?.code === "string" ? rec.code : "";
  const name = typeof rec?.name === "string" ? rec.name : "";
  const causeName = typeof rec?.cause?.name === "string" ? rec.cause.name : "";
  const msg = err instanceof Error ? err.message : String(err ?? "");

  if (
    code === "ERROR_INVALID_DOMAIN" ||
    code === "ERROR_INVALID_RP_ID" ||
    name === "SecurityError" ||
    causeName === "SecurityError"
  ) {
    return "domain_error";
  }

  if (
    code === "ERROR_CEREMONY_ABORTED" ||
    code === "ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY" ||
    name === "NotAllowedError" ||
    name === "AbortError" ||
    causeName === "NotAllowedError" ||
    causeName === "AbortError" ||
    /cancel|abort|not allowed|timed out/i.test(msg)
  ) {
    return "cancelled_or_no_match";
  }

  return "unknown";
}
