import { useSyncExternalStore } from "react";
import type { RemoteTelemetryStats } from "../lib/api";

export type RemoteRendererBackend = "webgpu" | "webgl2" | "canvas2d" | "video" | "demo";
export type WakeLockStatus = "active" | "unsupported" | "battery_blocked";

export interface ExtendedRemoteTelemetryStats extends RemoteTelemetryStats {
  rendererBackend: RemoteRendererBackend;
  wakeLockStatus: WakeLockStatus;
}

const INITIAL_TELEMETRY: ExtendedRemoteTelemetryStats = {
  rttMs: 0,
  fps: 0,
  decodeMs: 0,
  encodeMs: 0,
  jitterMs: 0,
  bitrateKbps: 0,
  codec: "--",
  packetLossPct: 0,
  transport: "webrtc-direct",
  iceState: "new",
  resolution: "--",
  virtualDisplayActive: false,
  audioUnlocked: false,
  audioMuted: true,
  rendererBackend: "video",
  wakeLockStatus: "unsupported",
};

type StoreListener = () => void;
type RealtimeEventListener = (eventType: string, payload: Record<string, unknown>) => void;

let currentStats: ExtendedRemoteTelemetryStats = { ...INITIAL_TELEMETRY };
const statsListeners = new Set<StoreListener>();
const realtimeListeners = new Set<RealtimeEventListener>();

function notifyStats() {
  for (const listener of statsListeners) {
    try {
      listener();
    } catch {
      // keep telemetry bus resilient
    }
  }
}

export function getRemoteTelemetrySnapshot(): ExtendedRemoteTelemetryStats {
  return currentStats;
}

export function updateRemoteTelemetry(patch: Partial<ExtendedRemoteTelemetryStats>): void {
  currentStats = { ...currentStats, ...patch };
  notifyStats();
}

export function resetRemoteTelemetry(): void {
  currentStats = { ...INITIAL_TELEMETRY };
  notifyStats();
}

export function subscribeRemoteTelemetry(listener: StoreListener): () => void {
  statsListeners.add(listener);
  return () => {
    statsListeners.delete(listener);
  };
}

/**
 * Isolated 1 Hz telemetry hook backed by useSyncExternalStore.
 * Subscribe ONLY inside tiny HUD leaf components (e.g. Telemetry pill / Stats popover)
 * so streaming telemetry never triggers re-renders in AppShell, ModeDeck, or Canvas.
 */
export function useRemoteTelemetry(): ExtendedRemoteTelemetryStats {
  return useSyncExternalStore(
    subscribeRemoteTelemetry,
    getRemoteTelemetrySnapshot,
    getRemoteTelemetrySnapshot
  );
}

/**
 * Lightweight realtime pub/sub bridge invoked by useConsoleRealtime for
 * `host_wake_progress`, `host_status_changed`, and `remote_sessions_changed`.
 */
export function emitRemoteRealtimeEvent(
  eventType: string,
  payload: Record<string, unknown>
): void {
  for (const listener of realtimeListeners) {
    try {
      listener(eventType, payload);
    } catch {
      // ignore subscriber failure
    }
  }
}

export function subscribeRemoteRealtimeEvent(listener: RealtimeEventListener): () => void {
  realtimeListeners.add(listener);
  return () => {
    realtimeListeners.delete(listener);
  };
}
