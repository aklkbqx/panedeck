import type { RemoteProviderAdapter } from "../types";
import { createIpKvmProvider } from "./ipkvm";
import { createMoonlightWebRtcProvider } from "./moonlight-webrtc";
import { createRdpVncProvider } from "./rdp-vnc";
import { createTouchpadOnlyProvider } from "./touchpad";

export { createIpKvmProvider } from "./ipkvm";
export {
  createMoonlightWebRtcProvider,
  type GatewaySocketLike,
  type GatewayWsFactory,
} from "./moonlight-webrtc";
export { createRdpVncProvider } from "./rdp-vnc";
export { createTouchpadOnlyProvider } from "./touchpad";
export {
  gatewayFetch,
  getRemoteSecretsDir,
  loadOrInitGatewayToken,
  normalizeCertPin,
  readHostRemoteSecret,
  resolveLoopbackGatewayEndpoint,
  resolveMediaGatewayNetworkConfig,
  resolveValidatedAgentOrigin,
  resolveValidatedTargetHost,
  validateBinaryInputFrame,
  validateClipboardText,
  validateRemoteStreamPort,
} from "./shared";

export function createDefaultRemoteProviders(opts?: {
  gatewayUrl?: string;
  gatewayToken?: string;
  fetchImpl?: typeof fetch;
}): RemoteProviderAdapter[] {
  return [
    createMoonlightWebRtcProvider({
      gatewayUrl: opts?.gatewayUrl,
      gatewayToken: opts?.gatewayToken,
      fetchImpl: opts?.fetchImpl,
    }),
    createRdpVncProvider({
      sidecarUrl: opts?.gatewayUrl,
      gatewayToken: opts?.gatewayToken,
      fetchImpl: opts?.fetchImpl,
    }),
    createTouchpadOnlyProvider({
      fetchImpl: opts?.fetchImpl,
    }),
    createIpKvmProvider({
      gatewayUrl: opts?.gatewayUrl,
      gatewayToken: opts?.gatewayToken,
      fetchImpl: opts?.fetchImpl,
    }),
  ];
}
