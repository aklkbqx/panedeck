import { toast } from "sonner";
import type { MessageKey } from "../i18n";
import type { RemoteProvider } from "../lib/api";
import type { CreateRemoteSessionResponse } from "../lib/api-remote";
import { deleteRemoteSession } from "../lib/api-remote";
import { RemoteWebRtcClient, type RemoteDisplayInfo } from "../lib/remote/remote-webrtc-client";
import type { RemoteLifecycleStatus } from "./remote-context-types";
import {
  resolveKillToastKey,
  resolveNonFatalToastKey,
  resolveRemoteErrorKey as resolveRemoteErrorKeyPure,
  type RemoteErrorMessageKey,
} from "./remote-error-keys";
import { updateRemoteTelemetry } from "./remote-telemetry-store";

// Compile-time guard: every remote error key must be a valid i18n MessageKey.
type _AssertRemoteErrorKeysValid = RemoteErrorMessageKey extends MessageKey ? true : never;
const _assertRemoteErrorKeysValid: _AssertRemoteErrorKeysValid = true;
void _assertRemoteErrorKeysValid;

export function resolveRemoteErrorKey(code: string | null): MessageKey {
  return resolveRemoteErrorKeyPure(code);
}

export interface LiveRemoteClientHooks {
  audioMuted: boolean;
  setStatus: (v: RemoteLifecycleStatus | ((cur: RemoteLifecycleStatus) => RemoteLifecycleStatus)) => void;
  setErrorMessage: (v: string | null) => void;
  setDisplayInfo: (info: RemoteDisplayInfo) => void;
  setSessionId: (v: string | null) => void;
  setMinimized: (v: boolean) => void;
  setWssCanvasActive: (v: boolean) => void;
  bumpCanvasKey: () => void;
  onIdleWarning: (sec: number) => void;
  t: (key: MessageKey) => string;
}

export function createLiveRemoteClient(
  res: CreateRemoteSessionResponse,
  fallbackProvider: RemoteProvider,
  hooks: LiveRemoteClientHooks
): RemoteWebRtcClient {
  return new RemoteWebRtcClient({
    sessionId: res.sessionId!,
    ticket: res.ticket!,
    provider: res.provider ?? fallbackProvider,
    iceServers: res.iceServers ?? [],
    audioMuted: hooks.audioMuted,
    callbacks: {
      onStateChange: (nextState, reason) => {
        if (nextState === "connected") {
          hooks.setStatus("connected");
          hooks.setErrorMessage(null);
        } else if (nextState === "reconnecting") {
          hooks.setStatus("reconnecting");
        } else if (nextState === "error") {
          hooks.setStatus("error");
          hooks.setErrorMessage(reason ?? "stream_error");
          hooks.setSessionId(null);
          hooks.setMinimized(false);
          if (res.sessionId && reason !== "host_session_active") {
            void deleteRemoteSession(res.sessionId).catch(() => undefined);
          }
          toast.error(hooks.t(resolveRemoteErrorKey(reason ?? null)));
        } else if (nextState === "closed") {
          hooks.setStatus((cur) => (cur === "error" ? cur : "idle"));
        }
      },
      onNonFatalError: (reason) => {
        toast.error(hooks.t(resolveNonFatalToastKey(reason)));
      },
      onDisplayInfo: hooks.setDisplayInfo,
      onTelemetry: updateRemoteTelemetry,
      onIdleWarning: hooks.onIdleWarning,
      onWssFallbackChange: hooks.setWssCanvasActive,
      onRendererLost: hooks.bumpCanvasKey,
      onSessionKilled: (reason) => {
        toast.info(hooks.t(resolveKillToastKey(reason)));
        hooks.setStatus("idle");
        hooks.setSessionId(null);
        hooks.setMinimized(false);
      },
    },
  });
}
