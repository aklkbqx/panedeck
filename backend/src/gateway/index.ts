export {
  buildFfmpegCaptureArgs,
  normalizeCaptureOptions,
  primaryEncoderForPlatform,
  resolveFfmpegBinary,
  spawnScreenCapture,
  type CaptureEncoderKind,
  type CaptureHandle,
  type CaptureOptions,
  type NormalizedCaptureOptions,
} from "./capture";
export {
  buildAvcDecoderConfigRecord,
  H264AccessUnitFramer,
  parseSpsDimensions,
  type H264FramerCallbacks,
  type H264FramerOptions,
  type H264VideoConfig,
} from "./h264-framer";
export {
  createRemoteGatewayApp,
  type RemoteGatewayDeps,
} from "./server";
export {
  GatewaySessionBridge,
  type GatewayAgentWsFactory,
  type GatewaySessionBridgeDeps,
  type GatewaySessionSpec,
  type GatewaySocketTransport,
} from "./session-bridge";
export type { GatewaySocketLike } from "../remote/providers/moonlight-session";
