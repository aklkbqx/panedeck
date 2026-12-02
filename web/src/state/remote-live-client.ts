import { toast } from "sonner";
import type { MessageKey } from "../i18n";
import type { RemoteProvider } from "../lib/api";
import type { CreateRemoteSessionResponse } from "../lib/api-remote";
import { RemoteWebRtcClient, type RemoteDisplayInfo } from "../lib/remote/remote-webrtc-client";
import type { RemoteLifecycleStatus } from "./remote-context-types";
import { updateRemoteTelemetry } from "./remote-telemetry-store";

function resolveKillToastKey(reason: string): MessageKey {
  if (reason === "idle_timeout") return "remote.errSessionIdleClosed";
  if (reason === "session_expired") return "remote.errSessionExpired";
  if (reason === "session_takeover") return "remote.disconnect";
  return "remote.killAll";
}

export interface LiveRemoteClientHooks {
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
    audioMuted: false,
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
          if (reason === "provider_unavailable") {
            toast.error(hooks.t("remote.errProviderUnavailable"));
          }
        } else if (nextState === "closed") {
          hooks.setStatus((cur) => (cur === "error" ? cur : "idle"));
        }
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
