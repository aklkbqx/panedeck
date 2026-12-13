import type {
  HostNode,
  MonitorConfig,
  PeerRelayConfig,
  PrimaryRelayConfig,
  SplitModeConfig,
  UsbHubBinding,
  WorkspaceMode,
} from "./config-types";
import { sanitizeHostIp, sanitizeHosts, sanitizeMode } from "./config-sanitize";

function extractSafeHostFromUrl(rawUrl: string | undefined): string | undefined {
  if (!rawUrl?.trim()) return undefined;
  try {
    const u = new URL(rawUrl.trim());
    return sanitizeHostIp(u.hostname) || undefined;
  } catch {
    // Invalid relay URL; omit derived host IP cleanly
    return undefined;
  }
}

function modeFieldsChanged(prev: WorkspaceMode, next: WorkspaceMode): boolean {
  return (
    prev.label !== next.label ||
    prev.inputVcp !== next.inputVcp ||
    (prev.usbBounceInputVcp ?? null) !== (next.usbBounceInputVcp ?? null) ||
    (prev.usbVcp ?? "") !== (next.usbVcp ?? "") ||
    (prev.usbValue ?? null) !== (next.usbValue ?? null)
  );
}

function hostIdentityFieldsChanged(prev: HostNode | undefined, next: HostNode): boolean {
  if (!prev) return true;
  return (
    prev.label !== next.label ||
    prev.inputVcp !== next.inputVcp ||
    (prev.usbBounceInputVcp ?? null) !== (next.usbBounceInputVcp ?? null) ||
    (prev.usbVcp ?? "") !== (next.usbVcp ?? "") ||
    (prev.usbValue ?? null) !== (next.usbValue ?? null)
  );
}

function applyModeToHostNode(host: HostNode, mode: WorkspaceMode): HostNode {
  const next: HostNode = { ...host, label: mode.label, inputVcp: mode.inputVcp };
  if (typeof mode.usbBounceInputVcp === "number") next.usbBounceInputVcp = mode.usbBounceInputVcp;
  else delete next.usbBounceInputVcp;
  if (mode.usbVcp && typeof mode.usbValue === "number") {
    next.usbVcp = mode.usbVcp;
    next.usbValue = mode.usbValue;
  } else {
    delete next.usbVcp;
    delete next.usbValue;
  }
  return next;
}

function applyHostNodeToMode(mode: WorkspaceMode, host: HostNode): WorkspaceMode {
  return sanitizeMode(
    {
      ...mode,
      label: host.label,
      inputVcp: host.inputVcp,
      usbBounceInputVcp: host.usbBounceInputVcp ?? null,
      usbVcp: host.usbVcp ?? "",
      usbValue: host.usbValue ?? null,
    },
    mode
  );
}

/** Synchronizes legacy `modes.*` and v2 `hosts[]` using changed-field diffs so neither surface clobbers the other. */
export function syncHostsAndModes(
  body: Partial<MonitorConfig>,
  cur: MonitorConfig,
  nextPeer: PeerRelayConfig,
  nextPrimary: PrimaryRelayConfig,
  nextSplit: SplitModeConfig,
  nextUsbBinding: UsbHubBinding
): { nextModes: { mac: WorkspaceMode; windows: WorkspaceMode }; nextHosts: HostNode[] } {
  let nextModes = {
    mac: sanitizeMode(body.modes?.mac, cur.modes.mac),
    windows: sanitizeMode(body.modes?.windows, cur.modes.windows),
  };
  let nextHosts = body.hosts !== undefined ? sanitizeHosts(body.hosts, cur.hosts) : cur.hosts;

  const primaryModeChanged = body.modes?.mac !== undefined && modeFieldsChanged(cur.modes.mac, nextModes.mac);
  const peerModeChanged = body.modes?.windows !== undefined && modeFieldsChanged(cur.modes.windows, nextModes.windows);
  const primaryRelayUrlChanged =
    body.primaryRelay !== undefined && (cur.primaryRelay?.url ?? "") !== nextPrimary.url;
  const peerRelayUrlChanged =
    body.peerRelay !== undefined && cur.peerRelay.windowsUrl !== nextPeer.windowsUrl;
  const usbBindingChanged =
    body.usbHubBinding !== undefined && cur.usbHubBinding.vidPid !== nextUsbBinding.vidPid;

  if (body.hosts !== undefined) {
    const pHost = nextHosts.find((h) => h.id === "primary" || h.role === "primary");
    const prevPHost = cur.hosts.find((h) => h.id === pHost?.id);
    const sHost = nextHosts.find((h) => h.id === "peer" || (h.role === "peer" && h !== pHost));
    const prevSHost = cur.hosts.find((h) => h.id === sHost?.id);

    if (pHost && (!primaryModeChanged && (body.modes === undefined || hostIdentityFieldsChanged(prevPHost, pHost)))) {
      nextModes = { ...nextModes, mac: applyHostNodeToMode(nextModes.mac, pHost) };
    }
    if (sHost && (!peerModeChanged && (body.modes === undefined || hostIdentityFieldsChanged(prevSHost, sHost)))) {
      nextModes = { ...nextModes, windows: applyHostNodeToMode(nextModes.windows, sHost) };
    }
  }

  const prevPrimaryHost = cur.hosts.find((h) => h.id === "primary" || h.role === "primary");
  const prevPeerHost = cur.hosts.find(
    (h) => h.id === "peer" || (h.role === "peer" && h !== prevPrimaryHost)
  );
  const prevPrimaryRelayIp = extractSafeHostFromUrl(cur.primaryRelay?.url);
  const prevPeerRelayIp = extractSafeHostFromUrl(cur.peerRelay.windowsUrl);
  const nextPrimaryRelayIp = extractSafeHostFromUrl(nextPrimary.url);
  const nextPeerRelayIp = extractSafeHostFromUrl(nextPeer.windowsUrl);

  const primaryUrlIp = nextPrimaryRelayIp;
  const peerUrlIp =
    peerRelayUrlChanged && nextPeerRelayIp
      ? nextPeerRelayIp
      : sanitizeHostIp(nextSplit.windowsHost) || nextPeerRelayIp;
  const needsHostPropagation =
    primaryModeChanged ||
    peerModeChanged ||
    primaryRelayUrlChanged ||
    peerRelayUrlChanged ||
    usbBindingChanged ||
    (body.hosts === undefined &&
      (body.modes !== undefined ||
        body.peerRelay !== undefined ||
        body.primaryRelay !== undefined ||
        body.split !== undefined ||
        body.usbHubBinding !== undefined));

  if (needsHostPropagation) {
    const primaryTarget = nextHosts.find((h) => h.id === "primary" || h.role === "primary");
    const peerTarget = nextHosts.find(
      (h) => h.id === "peer" || (h.role === "peer" && h !== primaryTarget)
    );
    nextHosts = nextHosts.map((h) => {
      if (h === primaryTarget) {
        const updated = primaryModeChanged || body.hosts === undefined ? applyModeToHostNode(h, nextModes.mac) : { ...h };
        if (primaryRelayUrlChanged || (body.hosts === undefined && nextPrimary.url)) {
          if (nextPrimary.url) updated.peerUrl = nextPrimary.url;
          else delete updated.peerUrl;
        }
        if (
          primaryUrlIp &&
          (!updated.ip ||
            (primaryRelayUrlChanged &&
              (updated.ip === prevPrimaryHost?.ip || updated.ip === prevPrimaryRelayIp)))
        ) {
          updated.ip = primaryUrlIp;
        }
        if (usbBindingChanged || (body.hosts === undefined && body.usbHubBinding !== undefined)) {
          if (nextUsbBinding.vidPid) updated.usbHubVidPid = nextUsbBinding.vidPid;
          else delete updated.usbHubVidPid;
        }
        return updated;
      }
      if (h === peerTarget) {
        const updated = peerModeChanged || body.hosts === undefined ? applyModeToHostNode(h, nextModes.windows) : { ...h };
        if (peerRelayUrlChanged || (body.hosts === undefined && nextPeer.windowsUrl)) {
          if (nextPeer.windowsUrl) updated.peerUrl = nextPeer.windowsUrl;
          else delete updated.peerUrl;
        }
        if (
          peerUrlIp &&
          (!updated.ip ||
            (peerRelayUrlChanged &&
              (updated.ip === prevPeerHost?.ip || updated.ip === prevPeerRelayIp)))
        ) {
          updated.ip = peerUrlIp;
        }
        return updated;
      }
      return h;
    });
  }
  return { nextModes, nextHosts };
}
