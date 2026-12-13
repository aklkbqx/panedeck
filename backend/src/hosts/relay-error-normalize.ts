/**
 * Maps raw `fetch`/WebSocket transport errors (such as Bun's URL typo hints or OS errno text)
 * to sanitized, stable error codes safe for API responses and persisted event logs.
 */
export function normalizeRelayTransportError(err: unknown, fallback = "relay_unreachable"): string {
  if (!(err instanceof Error)) return fallback;
  const name = err.name || "";
  const msg = err.message || "";
  if (name === "AbortError" || name === "TimeoutError" || /timed?\s*out/i.test(msg)) {
    return "relay_timeout";
  }
  if (/EHOSTUNREACH|ENETUNREACH|no route to host/i.test(msg)) {
    return "host_unreachable";
  }
  if (/ECONNREFUSED|connection refused/i.test(msg)) {
    return "connection_refused";
  }
  if (/ECONNRESET|EPIPE|socket closed|connection closed/i.test(msg)) {
    return "connection_reset";
  }
  return fallback;
}
