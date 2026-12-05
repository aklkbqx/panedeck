import type { RemoteTelemetryStats } from "../api";

export interface RemoteMonitorInfo {
  id: string;
  index: number;
  label: string;
  width: number;
  height: number;
  primary: boolean;
}

export interface RemoteDisplayInfo {
  width: number;
  height: number;
  isVirtual: boolean;
  monitors: RemoteMonitorInfo[];
  lockScreenActive: boolean;
}

export interface StatsPollCursor {
  lastBytesReceived: number;
  lastStatsTs: number;
  lastFramesDecoded: number;
  currentTransport: RemoteTelemetryStats["transport"];
}

export function buildSignalWsUrl(httpOrigin: string): string {
  const clean = httpOrigin.replace(/\/+$/, "");
  if (clean.startsWith("https://")) return `wss://${clean.slice("https://".length)}/api/remote/signal`;
  if (clean.startsWith("http://")) return `ws://${clean.slice("http://".length)}/api/remote/signal`;
  return `ws://${clean}/api/remote/signal`;
}

export function probeWebRtcCodecs(): string[] {
  const caps =
    typeof RTCRtpReceiver !== "undefined" && typeof RTCRtpReceiver.getCapabilities === "function"
      ? RTCRtpReceiver.getCapabilities("video")?.codecs ?? []
      : [];
  const out: string[] = [];
  const mimes = new Set(caps.map((c) => c.mimeType.toLowerCase()));
  if (mimes.has("video/h265") || mimes.has("video/hevc")) out.push("hvc1");
  out.push("h264");
  if (mimes.has("video/av1")) out.push("av1");
  return out;
}

export function parseDisplayInfoMessage(msg: Record<string, unknown>): RemoteDisplayInfo {
  const width = Number(msg.width ?? 1920);
  const height = Number(msg.height ?? 1080);
  const monitorsRaw = Array.isArray(msg.monitors) ? msg.monitors : [];
  const monitors: RemoteMonitorInfo[] =
    monitorsRaw.length > 0
      ? monitorsRaw.map((m, idx) => {
          const rec = m as Record<string, unknown>;
          const rawId = rec.id !== undefined && rec.id !== null ? String(rec.id) : String(idx);
          const monIndex =
            typeof rec.index === "number" &&
            Number.isInteger(rec.index) &&
            rec.index >= 0 &&
            rec.index < monitorsRaw.length
              ? rec.index
              : idx;
          const label =
            typeof rec.name === "string" && rec.name.trim()
              ? rec.name
              : typeof rec.label === "string" && rec.label.trim()
                ? rec.label
                : `Display ${idx + 1}`;
          return {
            id: rawId,
            index: monIndex,
            label,
            width: Number(rec.width ?? width),
            height: Number(rec.height ?? height),
            primary: Boolean(rec.isPrimary ?? rec.primary ?? idx === 0),
          };
        })
      : [{ id: "0", index: 0, label: "Display 1", width, height, primary: true }];

  return {
    width,
    height,
    isVirtual: Boolean(msg.isVirtual),
    monitors,
    lockScreenActive: Boolean(msg.lockScreenActive),
  };
}

export async function collectWebRtcStatsPatch(
  pc: RTCPeerConnection,
  cursor: StatsPollCursor
): Promise<Partial<RemoteTelemetryStats>> {
  const report = await pc.getStats();
  const now = performance.now();
  const dtSec = cursor.lastStatsTs > 0 ? Math.max(0.2, (now - cursor.lastStatsTs) / 1000) : 1;
  const patch: Partial<RemoteTelemetryStats> = { transport: cursor.currentTransport };
  const codecMap = new Map<string, string>();
  const candidateTypes = new Map<string, string>();

  report.forEach((entry) => {
    if (entry.type === "codec" && typeof entry.mimeType === "string") {
      codecMap.set(entry.id, entry.mimeType.replace(/^video\//i, "").toUpperCase());
    } else if (
      (entry.type === "local-candidate" || entry.type === "remote-candidate") &&
      typeof entry.candidateType === "string"
    ) {
      candidateTypes.set(entry.id, entry.candidateType);
    }
  });

  report.forEach((entry) => {
    if (entry.type === "candidate-pair" && entry.state === "succeeded" && entry.nominated) {
      if (typeof entry.currentRoundTripTime === "number") {
        patch.rttMs = Math.round(entry.currentRoundTripTime * 1000);
      }
      const localType = candidateTypes.get(String(entry.localCandidateId ?? ""));
      const remoteType = candidateTypes.get(String(entry.remoteCandidateId ?? ""));
      cursor.currentTransport =
        localType === "relay" || remoteType === "relay" ? "webrtc-turn" : "webrtc-direct";
      patch.transport = cursor.currentTransport;
    }

    if (entry.type === "inbound-rtp" && entry.kind === "video") {
      const bytes = Number(entry.bytesReceived ?? 0);
      if (cursor.lastBytesReceived > 0 && bytes >= cursor.lastBytesReceived) {
        patch.bitrateKbps = Math.round(((bytes - cursor.lastBytesReceived) * 8) / (dtSec * 1000));
      }
      cursor.lastBytesReceived = bytes;

      const frames = Number(entry.framesDecoded ?? 0);
      if (typeof entry.framesPerSecond === "number") {
        patch.fps = Math.round(entry.framesPerSecond);
      } else if (cursor.lastFramesDecoded > 0 && frames >= cursor.lastFramesDecoded) {
        patch.fps = Math.round((frames - cursor.lastFramesDecoded) / dtSec);
      }
      cursor.lastFramesDecoded = frames;

      if (typeof entry.totalDecodeTime === "number" && frames > 0) {
        patch.decodeMs = Number(((entry.totalDecodeTime / frames) * 1000).toFixed(1));
      }
      if (typeof entry.jitter === "number") {
        patch.jitterMs = Number((entry.jitter * 1000).toFixed(1));
      }
      const lost = Number(entry.packetsLost ?? 0);
      const recvd = Number(entry.packetsReceived ?? 0);
      if (lost + recvd > 0) {
        patch.packetLossPct = Number(((lost / (lost + recvd)) * 100).toFixed(2));
      }
      if (entry.codecId && codecMap.has(String(entry.codecId))) {
        patch.codec = codecMap.get(String(entry.codecId));
      }
      if (
        typeof entry.frameWidth === "number" &&
        typeof entry.frameHeight === "number" &&
        entry.frameWidth > 0
      ) {
        patch.resolution = `${entry.frameWidth}x${entry.frameHeight}`;
      }
    }
  });

  cursor.lastStatsTs = now;
  return patch;
}

export function applyLowLatencyReceiverHints(receiver: RTCRtpReceiver): void {
  const rx = receiver as RTCRtpReceiver & {
    jitterBufferTarget?: number | null;
    playoutDelayHint?: number;
  };
  if ("jitterBufferTarget" in rx) {
    try {
      rx.jitterBufferTarget = 0;
    } catch {
      // ignore unsupported range
    }
  }
  if ("playoutDelayHint" in rx) {
    try {
      rx.playoutDelayHint = 0;
    } catch {
      // ignore unsupported hint
    }
  }
}
