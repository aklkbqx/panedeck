import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import type { RemoteWebRtcClient } from "../lib/remote/remote-webrtc-client";
import { updateRemoteTelemetry } from "./remote-telemetry-store";

/**
 * Manages iOS Safari / Android Chrome AudioContext user-gesture unlock and mute toggles.
 */
export function useRemoteAudioControl(clientRef: MutableRefObject<RemoteWebRtcClient | null>) {
  const [audioMuted, setAudioMuted] = useState(true);
  const [audioUnlocked, setAudioUnlocked] = useState(false);
  const audioMutedRef = useRef(true);
  const audioCtxRef = useRef<AudioContext | null>(null);

  useEffect(() => {
    return () => {
      const ctx = audioCtxRef.current;
      audioCtxRef.current = null;
      if (ctx && ctx.state !== "closed") {
        void ctx.close().catch(() => undefined);
      }
    };
  }, []);

  const unlockAudio = useCallback(() => {
    try {
      const AudioCtor =
        typeof window !== "undefined"
          ? window.AudioContext ??
            (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
          : undefined;
      if (AudioCtor) {
        if (!audioCtxRef.current || audioCtxRef.current.state === "closed") {
          audioCtxRef.current = new AudioCtor();
        }
        if (audioCtxRef.current.state === "suspended") {
          void audioCtxRef.current.resume().catch(() => undefined);
        }
      }
      audioMutedRef.current = false;
      setAudioUnlocked(true);
      setAudioMuted(false);
      clientRef.current?.setAudioMuted(false);
      updateRemoteTelemetry({ audioUnlocked: true, audioMuted: false });
    } catch (err) {
      void err;
    }
  }, [clientRef]);

  const toggleAudioMute = useCallback(() => {
    const next = !audioMutedRef.current;
    if (!next) {
      unlockAudio();
      return;
    }
    audioMutedRef.current = true;
    setAudioMuted(true);
    clientRef.current?.setAudioMuted(true);
    updateRemoteTelemetry({ audioMuted: true });
  }, [clientRef, unlockAudio]);

  return { audioMuted, audioUnlocked, unlockAudio, toggleAudioMute };
}
