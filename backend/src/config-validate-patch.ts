import type { MonitorConfig } from "./config-types";
import { normalizeAllowedPeerUrl, sanitizeHostIp } from "./config-sanitize";
import { normalizeAllowedHostRelayUrl, sanitizeMacAddress } from "./config-sanitize-hosts";

function pushIfInvalidNonEmptyString(
  fields: string[],
  fieldName: string,
  raw: unknown,
  isValid: (v: string) => boolean
): void {
  if (typeof raw !== "string") return;
  const trimmed = raw.trim();
  if (!trimmed) return;
  if (!isValid(trimmed)) fields.push(fieldName);
}

/**
 * Strictly validates explicit non-empty network/host address fields on API config writes
 * so invalid endpoints or MACs fail fast with HTTP 400 while allowing `""` clears and omitted fields.
 */
export function validateConfigPatch(patch: Partial<MonitorConfig>): string[] {
  const fields: string[] = [];
  if (!patch || typeof patch !== "object") return fields;

  pushIfInvalidNonEmptyString(
    fields,
    "peerRelay.windowsUrl",
    patch.peerRelay?.windowsUrl,
    (v) => normalizeAllowedPeerUrl(v) !== null
  );
  pushIfInvalidNonEmptyString(
    fields,
    "primaryRelay.url",
    patch.primaryRelay?.url,
    (v) => normalizeAllowedPeerUrl(v) !== null
  );
  pushIfInvalidNonEmptyString(
    fields,
    "split.windowsHost",
    patch.split?.windowsHost,
    (v) => sanitizeHostIp(v) !== ""
  );
  pushIfInvalidNonEmptyString(
    fields,
    "audio.windowsHost",
    patch.audio?.windowsHost,
    (v) => sanitizeHostIp(v) !== ""
  );

  if (Array.isArray(patch.hosts)) {
    for (let i = 0; i < patch.hosts.length; i += 1) {
      const h = patch.hosts[i];
      if (!h || typeof h !== "object") continue;
      pushIfInvalidNonEmptyString(
        fields,
        `hosts[${i}].peerUrl`,
        h.peerUrl,
        (v) => normalizeAllowedHostRelayUrl(v) !== null
      );
      pushIfInvalidNonEmptyString(
        fields,
        `hosts[${i}].ip`,
        h.ip,
        (v) => sanitizeHostIp(v) !== ""
      );
      pushIfInvalidNonEmptyString(
        fields,
        `hosts[${i}].wolMac`,
        h.wolMac,
        (v) => sanitizeMacAddress(v) !== ""
      );
    }
  }
  return fields;
}
