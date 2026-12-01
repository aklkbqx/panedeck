import type { MonitorConfig } from "../../config";
import type { UsbHubStatus } from "../../ddc";
import type { KvmStatus } from "../../kvm";
import type { ModeDiagnosticHint, ModeInputDiagnostics } from "../context";
import type { ModeId } from "./vcp-dispatch";

export interface ModeSyncTargets {
  usb: boolean;
  kvm: boolean;
  audio: boolean;
}

export interface ModeBridgePolicy {
  kvmActiveByModule: boolean;
  audioActiveByModule: boolean;
  audioSonoBusManaged: boolean;
  syncTargets: ModeSyncTargets;
}

/** Computes which bridges (USB, KVM, Audio) participate in Phase 2 sync for a target mode. */
export function computeModeBridgePolicy(
  config: MonitorConfig,
  modeId: ModeId,
  splitConfig: MonitorConfig["split"] = config.split
): ModeBridgePolicy {
  const kvmActiveByModule =
    config.modules.kvm &&
    config.modules.kvmProvider !== "none" &&
    config.modules.kvmProvider !== "hardware-usb" &&
    splitConfig.autoManageDeskflow;
  const audioActiveByModule =
    config.modules.audio && config.modules.audioProvider !== "none";
  const audioSonoBusManaged =
    audioActiveByModule &&
    config.modules.audioProvider === "sonobus-aoo" &&
    config.audio.autoManageWithMode;

  return {
    kvmActiveByModule,
    audioActiveByModule,
    audioSonoBusManaged,
    syncTargets: {
      usb: modeId === "windows",
      kvm: kvmActiveByModule,
      audio: audioActiveByModule && config.audio.autoManageWithMode,
    },
  };
}

/** Builds standardized KVM controller options with optional provider override. */
export function buildKvmActionOpts(config: MonitorConfig) {
  return {
    windowsSshAlias: config.audio.windowsSshAlias,
    peerRelay: config.peerRelay,
    ...(config.modules.kvmProvider !== "deskflow"
      ? { provider: config.modules.kvmProvider }
      : {}),
  };
}

/** Builds diagnostics for a failed Windows mode Phase 1 input switch. */
export function buildFailedWindowsDiagnostics(opts: {
  config: MonitorConfig;
  finalUsb: UsbHubStatus;
  kvmStatus: KvmStatus;
  usbVcpConfigured: boolean;
  usbVcpSent: boolean;
}): ModeInputDiagnostics {
  return {
    videoSwitched: false,
    usbMoved: false,
    hubAttachedToMac: opts.finalUsb.hubAttachedToMac,
    attachedPeripherals: opts.finalUsb.peripherals,
    usbVcpConfigured: opts.usbVcpConfigured,
    usbVcpSent: opts.usbVcpSent,
    deskflowFallbackActive: false,
    deskflowClientConnected: opts.kvmStatus.windowsClientConnected,
    windowsReachable: opts.kvmStatus.windowsReachable,
    peerRelayEnabled: opts.config.peerRelay.enabled,
    hints: [],
  };
}

/** Builds actionable Windows Phase 2 diagnostics and recovery hints. */
export function buildWindowsPhase2Diagnostics(opts: {
  config: MonitorConfig;
  moved: boolean;
  finalUsb: UsbHubStatus;
  kvmStatus: KvmStatus;
  usbVcpConfigured: boolean;
  usbVcpSent: boolean;
  usbLockedReason?: "osd_kvm_locked_on_mac";
  deskflowFallback: boolean;
  deskflowClientConnected: boolean;
  deskflowError?: string;
}): ModeInputDiagnostics {
  const clientConnected = opts.kvmStatus.windowsClientConnected || opts.deskflowClientConnected;
  const hints: ModeDiagnosticHint[] = [];
  if (!opts.moved) {
    hints.push("set_osd_kvm_auto", "check_usb_b_cable");
    if (!opts.usbVcpConfigured) hints.push("configure_usb_vcp");
    if (opts.deskflowFallback) {
      hints.push(clientConnected ? "deskflow_cursor_edge" : "deskflow_client_offline");
    }
    if (!opts.config.peerRelay.enabled) hints.push("enable_peer_relay");
  }
  return {
    videoSwitched: true,
    usbMoved: opts.moved,
    hubAttachedToMac: opts.finalUsb.hubAttachedToMac,
    attachedPeripherals: opts.finalUsb.peripherals,
    usbVcpConfigured: opts.usbVcpConfigured,
    usbVcpSent: opts.usbVcpSent,
    usbLockedReason: opts.usbLockedReason,
    deskflowFallbackActive: opts.deskflowFallback,
    deskflowClientConnected: clientConnected,
    deskflowError: opts.deskflowError,
    windowsReachable: opts.kvmStatus.windowsReachable,
    peerRelayEnabled: opts.config.peerRelay.enabled,
    hints,
  };
}
