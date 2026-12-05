import type { IceServerConfig } from "../api";
import type { ExtendedRemoteTelemetryStats } from "../../state/remote-telemetry-store";
import {
  applyLowLatencyReceiverHints,
  parseDisplayInfoMessage,
  probeWebRtcCodecs,
  type RemoteDisplayInfo,
} from "./remote-webrtc-stats";

export interface PeerConnectionBridgeCallbacks {
  onSendSignal: (obj: Record<string, unknown>) => void;
  onTrackStream: (stream: MediaStream) => void;
  onIceStateChange: (state: RTCIceConnectionState) => void;
  onDisplayInfo: (info: RemoteDisplayInfo) => void;
  onClipboardData: (text: string) => void;
  onControlPong: (encodeMs?: number) => void;
  onTelemetry: (patch: Partial<ExtendedRemoteTelemetryStats>) => void;
  onError: (reason: string) => void;
}

/**
 * Encapsulates RTCPeerConnection setup, negotiated DataChannels (`ch1` realtime, `ch2` reliable),
 * SDP offer / ICE restart (`restart: true` & `iceRestart: true`), and control channel JSON parsing.
 */
export class RemotePeerConnectionBridge {
  private pc: RTCPeerConnection | null = null;
  private ch1: RTCDataChannel | null = null;
  private ch2: RTCDataChannel | null = null;
  private assembledStream: MediaStream | null = null;
  private readonly callbacks: PeerConnectionBridgeCallbacks;

  constructor(callbacks: PeerConnectionBridgeCallbacks) {
    this.callbacks = callbacks;
  }

  get peer(): RTCPeerConnection | null {
    return this.pc;
  }

  get iceState(): RTCIceConnectionState | null {
    return this.pc?.iceConnectionState ?? null;
  }

  get canRestart(): boolean {
    return Boolean(this.pc && this.pc.signalingState !== "closed");
  }

  async start(iceServers: IceServerConfig[]): Promise<void> {
    this.teardown();
    const pc = new RTCPeerConnection({
      iceServers: iceServers as RTCIceServer[],
      bundlePolicy: "max-bundle",
      rtcpMuxPolicy: "require",
    });
    this.pc = pc;
    pc.addTransceiver("video", { direction: "recvonly" });
    pc.addTransceiver("audio", { direction: "recvonly" });

    this.ch1 = pc.createDataChannel("input-realtime", {
      id: 1,
      negotiated: true,
      ordered: false,
      maxRetransmits: 0,
    });
    this.ch1.binaryType = "arraybuffer";
    this.ch2 = pc.createDataChannel("input-reliable", {
      id: 2,
      negotiated: true,
      ordered: true,
    });
    this.ch2.binaryType = "arraybuffer";
    this.ch2.onmessage = (ev) => this.handleControlMessage(ev.data);

    pc.ontrack = (ev) => {
      applyLowLatencyReceiverHints(ev.receiver);
      if (!this.assembledStream) this.assembledStream = new MediaStream();
      const incomingTracks =
        ev.streams[0] && ev.streams[0].getTracks().length > 0
          ? ev.streams[0].getTracks()
          : [ev.track];
      for (const track of incomingTracks) {
        const existingSameKind = this.assembledStream
          .getTracks()
          .filter((t) => t.kind === track.kind && t.id !== track.id);
        for (const oldTrack of existingSameKind) {
          this.assembledStream.removeTrack(oldTrack);
        }
        if (!this.assembledStream.getTracks().some((t) => t.id === track.id)) {
          this.assembledStream.addTrack(track);
        }
      }
      this.callbacks.onTrackStream(this.assembledStream);
    };
    pc.onicecandidate = (ev) => {
      if (ev.candidate) {
        this.callbacks.onSendSignal({ type: "ice_candidate", candidate: ev.candidate.toJSON() });
      }
    };
    pc.oniceconnectionstatechange = () => {
      if (this.pc === pc) this.callbacks.onIceStateChange(pc.iceConnectionState);
    };

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      this.callbacks.onSendSignal({ type: "offer", sdp: offer.sdp, codecs: probeWebRtcCodecs() });
    } catch {
      this.callbacks.onError("webrtc_offer_failed");
    }
  }

  async restartOffer(iceServers: IceServerConfig[]): Promise<void> {
    if (!this.pc) return this.start(iceServers);
    try {
      if (iceServers.length > 0 && typeof this.pc.setConfiguration === "function") {
        this.pc.setConfiguration({
          iceServers: iceServers as RTCIceServer[],
          bundlePolicy: "max-bundle",
          rtcpMuxPolicy: "require",
        });
      }
      if (typeof this.pc.restartIce === "function") this.pc.restartIce();
      const offer = await this.pc.createOffer({ iceRestart: true });
      await this.pc.setLocalDescription(offer);
      this.callbacks.onSendSignal({
        type: "offer",
        sdp: offer.sdp,
        restart: true,
        iceRestart: true,
      });
    } catch {
      await this.start(iceServers);
    }
  }

  applyAnswer(sdp: string): void {
    if (!this.pc) return;
    void this.pc.setRemoteDescription({ type: "answer", sdp }).catch(() => {
      this.callbacks.onError("sdp_answer_failed");
    });
  }

  addIceCandidate(candidate: RTCIceCandidateInit): void {
    if (this.pc) void this.pc.addIceCandidate(candidate).catch(() => undefined);
  }

  sendRealtime(buf: ArrayBuffer): boolean {
    if (!this.ch1 || this.ch1.readyState !== "open") return false;
    try {
      this.ch1.send(buf);
      return true;
    } catch {
      // DataChannel closed or send buffer saturated; caller treats false as dropped frame
      return false;
    }
  }

  sendReliable(data: string | ArrayBuffer): boolean {
    if (!this.ch2 || this.ch2.readyState !== "open") return false;
    try {
      this.ch2.send(data as string);
      return true;
    } catch {
      // DataChannel closed or send buffer saturated; caller treats false as dropped frame
      return false;
    }
  }

  teardown(): void {
    try {
      this.ch1?.close();
      this.ch2?.close();
      this.pc?.close();
    } catch (err) {
      void err;
    }
    this.ch1 = null;
    this.ch2 = null;
    this.pc = null;
    this.assembledStream = null;
  }

  private handleControlMessage(data: unknown): void {
    if (typeof data !== "string") return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(data) as Record<string, unknown>;
    } catch (err) {
      void err;
      return;
    }
    if (msg.type === "display_info") {
      const info = parseDisplayInfoMessage(msg);
      this.callbacks.onDisplayInfo(info);
      this.callbacks.onTelemetry({
        resolution: `${info.width}x${info.height}`,
        virtualDisplayActive: info.isVirtual,
      });
    } else if (msg.type === "clipboard_data" && typeof msg.text === "string") {
      this.callbacks.onClipboardData(msg.text);
    } else if (msg.type === "telemetry" || msg.type === "pong") {
      this.callbacks.onControlPong(typeof msg.encodeMs === "number" ? msg.encodeMs : undefined);
    }
  }
}
