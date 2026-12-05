import type { HostNode, RemoteProvider, WakeStage } from "../lib/api";
import type { TouchWirePoint } from "../lib/remote/remote-input-encoder";
import type { RemoteDisplayInfo } from "../lib/remote/remote-webrtc-client";

export type RemoteLifecycleStatus =
  | "idle"
  | "waking"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "error";

export type RemoteInputMode = "trackpad" | "direct";
export type RemoteQualityProfile = "auto" | "crisp-text" | "low-data-5g" | "lan-120fps";
export type RemoteDockSide = "bottom" | "left" | "right";

export interface WakeProgressInfo {
  hostId: string;
  wakeId?: string;
  stage: WakeStage;
  elapsedMs: number;
  startedAt: number;
  attempt: number;
  maxAttempts: number;
  via?: string;
  error?: string;
  recoveryHint?: string;
  autoConnectRemote: boolean;
  touchpadOnly?: boolean;
}

export interface ActiveRemoteSessionSummary {
  sessionId: string | null;
  hostId: string;
  hostLabel: string;
  provider: RemoteProvider;
  status: RemoteLifecycleStatus;
  minimized: boolean;
  error?: string;
}

export interface ConsoleRemoteContextValue {
  status: RemoteLifecycleStatus;
  minimized: boolean;
  setMinimized: (next: boolean) => void;
  activeHostId: string | null;
  activeHost: HostNode | null;
  activeProvider: RemoteProvider;
  sessionId: string | null;
  activeSession: ActiveRemoteSessionSummary | null;
  isFullscreenActive: boolean;
  isFullscreenOverlay: boolean;
  hasActiveSession: boolean;
  anyHostWaking: boolean;
  wakeProgressByHost: Record<string, WakeProgressInfo>;
  errorMessage: string | null;
  idleWarningSecLeft: number | null;
  lockScreenActive: boolean;
  lockScreenDismissed: boolean;
  dismissLockScreenHint: () => void;
  inputMode: RemoteInputMode;
  setInputMode: (mode: RemoteInputMode) => void;
  audioMuted: boolean;
  audioUnlocked: boolean;
  toggleAudioMute: () => void;
  unlockAudio: () => void;
  unlockAudioGesture: () => void;
  qualityProfile: RemoteQualityProfile;
  setQualityProfile: (profile: RemoteQualityProfile) => void;
  touchpadSensitivity: number;
  setTouchpadSensitivity: (val: number) => void;
  naturalScroll: boolean;
  setNaturalScroll: (next: boolean) => void;
  virtualDisplayEnabled: boolean;
  setVirtualDisplayEnabled: (enabled: boolean) => void;
  displayInfo: RemoteDisplayInfo;
  isDemoEngine: boolean;
  wssCanvasActive: boolean;
  canvasMountKey: number;
  wakeHost: (hostId: string, opts?: { autoConnectRemote?: boolean; touchpadOnly?: boolean }) => Promise<boolean>;
  startWakeOnly: (hostId: string) => Promise<void>;
  cancelWake: (hostId: string) => Promise<void>;
  connectHost: (hostId: string, opts?: { touchpadOnly?: boolean; takeover?: boolean }) => Promise<boolean>;
  startRemoteSession: (hostId: string, opts?: { wakeFirst?: boolean; touchpadOnly?: boolean; takeover?: boolean }) => Promise<void>;
  disconnect: (opts?: { lockHost?: boolean; sleepHost?: boolean }) => Promise<void>;
  disconnectSession: (opts?: { lockHost?: boolean; sleepHost?: boolean }) => Promise<void>;
  killAllSessions: () => Promise<boolean>;
  retryReconnect: () => Promise<void>;
  forceWssFallback: () => void;
  dismissError: () => void;
  resetIdleTimer: () => void;
  keepSessionAlive: () => void;
  attachVideoElement: (el: HTMLVideoElement | null) => void;
  attachCanvasElement: (el: HTMLCanvasElement | null) => void;
  setWssLoupeHandler: (fn: ((bitmap: ImageBitmap) => void) | null) => void;
  requestWssLoupeSample: (normX: number, normY: number, zoom: number) => void;
  sendMouseRel: (dx: number, dy: number, flags?: number) => void;
  sendMouseAbs: (xNorm: number, yNorm: number, displayId?: number, flags?: number) => void;
  sendWheel: (dx: number, dy: number, flags?: number) => void;
  sendTouch: (points: TouchWirePoint[]) => void;
  sendMouseBtn: (btn: number, down: boolean, mods?: number) => void;
  sendKey: (hidCode: number, down: boolean, repeat?: boolean, mods?: number) => void;
  sendTextUtf8: (text: string) => void;
  sendCombo: (hidCodes: number[]) => void;
  sendReleaseAll: () => void;
  sendResizeDisplay: (req: {
    width: number;
    height: number;
    dpr: number;
    refreshHz: number;
    mode: "virtual-fit" | "native";
  }) => void;
  sendClipboardSet: (text: string) => boolean;
  requestClipboardGet: () => Promise<string | null>;
  getDemoCursorNorm: () => { x: number; y: number } | null;
}

export const DEFAULT_DISPLAY_INFO: RemoteDisplayInfo = {
  width: 1920,
  height: 1080,
  isVirtual: false,
  monitors: [{ id: "0", index: 0, label: "Display 1", width: 1920, height: 1080, primary: true }],
  lockScreenActive: false,
};

export const DEFAULT_IDLE_TIMEOUT_SEC = 15 * 60;
export const IDLE_WARN_THRESHOLD_SEC = 60;

export function readStoredInputMode(hostId: string | null): RemoteInputMode {
  if (typeof window === "undefined") return "trackpad";
  try {
    return localStorage.getItem(`panedeck-remote-mode:${hostId ?? "default"}`) === "direct"
      ? "direct"
      : "trackpad";
  } catch {
    // Storage blocked in restricted/private webview; default to trackpad mode
    return "trackpad";
  }
}

export function writeStoredInputMode(hostId: string | null, mode: RemoteInputMode): void {
  try {
    localStorage.setItem(`panedeck-remote-mode:${hostId ?? "default"}`, mode);
  } catch {
    // ignore storage errors
  }
}

export function readLastRemoteHostId(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return localStorage.getItem("panedeck-remote-last-host");
  } catch {
    // Storage blocked in restricted/private webview; fall back to default host ordering
    return null;
  }
}

export function writeLastRemoteHostId(hostId: string): void {
  try {
    localStorage.setItem("panedeck-remote-last-host", hostId);
  } catch {
    // ignore storage errors
  }
}

export function readStoredDockSide(): RemoteDockSide {
  if (typeof window === "undefined") return "bottom";
  try {
    const raw = localStorage.getItem("panedeck-remote-dock-side");
    return raw === "left" || raw === "right" ? raw : "bottom";
  } catch {
    // Storage blocked in restricted/private webview; default to bottom dock
    return "bottom";
  }
}

export function writeStoredDockSide(side: RemoteDockSide): void {
  try {
    localStorage.setItem("panedeck-remote-dock-side", side);
  } catch {
    // ignore storage errors
  }
}

export function readStoredLoupeEnabled(): boolean {
  if (typeof window === "undefined") return true;
  try {
    return localStorage.getItem("panedeck-remote-loupe") !== "0";
  } catch {
    // Storage blocked in restricted/private webview; enable precision loupe by default
    return true;
  }
}

export function writeStoredLoupeEnabled(enabled: boolean): void {
  try {
    localStorage.setItem("panedeck-remote-loupe", enabled ? "1" : "0");
  } catch {
    // ignore storage errors
  }
}

export function readStoredNaturalScroll(): boolean {
  if (typeof window === "undefined") return true;
  try {
    return localStorage.getItem("panedeck-remote-natural-scroll") !== "0";
  } catch {
    // Ignore restricted storage errors and fall back to natural scroll default
    return true;
  }
}

export function writeStoredNaturalScroll(enabled: boolean): void {
  try {
    localStorage.setItem("panedeck-remote-natural-scroll", enabled ? "1" : "0");
  } catch {
    // ignore storage errors
  }
}
