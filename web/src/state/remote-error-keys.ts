export type RemoteErrorMessageKey =
  | "remote.errSessionIdleClosed"
  | "remote.errSessionExpired"
  | "remote.errSessionTakeover"
  | "remote.errSessionRevoked"
  | "remote.killAll"
  | "remote.errClipNotSupported"
  | "remote.errClipRateLimited"
  | "remote.errRateLimited"
  | "remote.clipTooLarge"
  | "remote.clipFetchFailed"
  | "remote.errInputFailed"
  | "remote.errInvalidInputFrame"
  | "remote.errHidOutOfRange"
  | "remote.errGeneric"
  | "remote.errHostOffline"
  | "remote.errSessionConflict"
  | "remote.errStepUpCancelled"
  | "remote.gatewayNotConfiguredHint"
  | "remote.errUnixSocketWsUnsupported"
  | "remote.errTargetHostBlocked"
  | "remote.errInvalidStreamPort"
  | "remote.errIpkvmCertPinRequired"
  | "remote.errMaxSessionsReached"
  | "remote.errGatewayDisconnected"
  | "remote.errAgentInputDisconnected"
  | "remote.errAuthRequired"
  | "remote.errResumeFailed"
  | "remote.errNetworkError"
  | "remote.errSessionCreateFailed"
  | "remote.errProviderUnavailable"
  | "remote.touchpadNotReadyHint"
  | "remote.errAuthTimeout"
  | "remote.errInvalidTicket"
  | "remote.errSignalConnect"
  | "remote.errWebCodecsUnavailable";

export function resolveKillToastKey(reason: string): RemoteErrorMessageKey {
  if (reason === "idle_timeout") return "remote.errSessionIdleClosed";
  if (reason === "session_expired") return "remote.errSessionExpired";
  if (reason === "session_takeover") return "remote.errSessionTakeover";
  if (reason === "session_revoked") return "remote.errSessionRevoked";
  return "remote.killAll";
}

export function resolveNonFatalToastKey(reason: string): RemoteErrorMessageKey {
  if (reason === "clipboard_not_supported") return "remote.errClipNotSupported";
  if (reason === "clipboard_rate_limited") return "remote.errClipRateLimited";
  if (reason === "rate_limited") return "remote.errRateLimited";
  if (
    reason === "clipboard_too_large" ||
    reason === "clipboard_text_required" ||
    reason === "forbidden_control_char" ||
    reason === "invalid_clipboard_text"
  ) {
    return "remote.clipTooLarge";
  }
  if (reason === "clipboard_failed") return "remote.clipFetchFailed";
  if (reason === "agent_input_ws_not_open" || reason === "agent_input_ws_closed") {
    return "remote.errAgentInputDisconnected";
  }
  if (reason === "upstream_video_ended") {
    return "remote.errProviderUnavailable";
  }
  if (reason === "invalid_input_frame") return "remote.errInvalidInputFrame";
  if (reason === "hid_usage_out_of_range") return "remote.errHidOutOfRange";
  if (
    reason === "input_dispatch_failed" ||
    reason === "input_rate_limited" ||
    reason === "agent_input_send_failed" ||
    reason === "touch_frame_unsupported_by_touchpad_agent" ||
    reason === "invalid_combo_codes" ||
    reason === "text_utf8_length_exceeded"
  ) {
    return "remote.errInputFailed";
  }
  return "remote.errGeneric";
}

export function resolveRemoteErrorKey(code: string | null): RemoteErrorMessageKey {
  switch (code) {
    case "host_offline":
      return "remote.errHostOffline";
    case "host_session_active":
      return "remote.errSessionConflict";
    case "step_up_required":
    case "step_up_cancelled":
      return "remote.errStepUpCancelled";
    case "remote_gateway_not_configured":
    case "rdp_sidecar_not_configured":
    case "gateway_ws_url_unavailable":
    case "rdp_ws_url_unavailable":
    case "ipkvm_ws_url_unavailable":
      return "remote.gatewayNotConfiguredHint";
    case "unix_socket_ws_unsupported":
      return "remote.errUnixSocketWsUnsupported";
    case "invalid_target_host_ssrf_blocked":
      return "remote.errTargetHostBlocked";
    case "blocked_or_invalid_stream_port":
      return "remote.errInvalidStreamPort";
    case "ipkvm_cert_pin_required":
      return "remote.errIpkvmCertPinRequired";
    case "max_remote_sessions_reached":
      return "remote.errMaxSessionsReached";
    case "rate_limited":
      return "remote.errRateLimited";
    case "gateway_closed":
    case "gateway_ws_not_open":
      return "remote.errGatewayDisconnected";
    case "agent_input_ws_closed":
    case "agent_input_ws_not_open":
      return "remote.errAgentInputDisconnected";
    case "auth_error":
    case "auth_in_progress":
    case "auth_required":
      return "remote.errAuthRequired";
    case "resume_failed":
      return "remote.errResumeFailed";
    case "network_error":
      return "remote.errNetworkError";
    case "session_create_failed":
      return "remote.errSessionCreateFailed";
    case "invalid_input_frame":
      return "remote.errInvalidInputFrame";
    case "hid_usage_out_of_range":
      return "remote.errHidOutOfRange";
    case "provider_unavailable":
    case "provider_closed":
    case "provider_not_registered":
    case "remote_disabled":
    case "remote_module_disabled":
    case "remote_disabled_for_host":
      return "remote.errProviderUnavailable";
    case "input_disabled":
    case "agent_input_opt_in_disabled":
    case "agent_peer_url_not_configured":
    case "agent_peer_url_invalid_or_missing":
    case "agent_relay_token_missing":
      return "remote.touchpadNotReadyHint";
    case "auth_timeout":
      return "remote.errAuthTimeout";
    case "invalid_ticket":
    case "ticket_invalid_or_used":
    case "ticket_expired":
    case "ticket_session_mismatch":
    case "missing_upgrade_meta":
    case "session_not_found":
    case "remote_session_not_found":
    case "session_closed":
    case "session_closed_during_open":
      return "remote.errInvalidTicket";
    case "signal_connect_failed":
    case "signal_closed":
    case "unauthorized":
    case "origin_not_allowed":
    case "origin_required":
    case "cross_site_blocked":
    case "bearer_blocked_in_tunnel":
    case "bearer_token_rotated":
      return "remote.errSignalConnect";
    case "session_revoked":
    case "session_owner_mismatch":
      return "remote.errSessionRevoked";
    case "webcodecs_unavailable":
      return "remote.errWebCodecsUnavailable";
    case "idle_timeout":
      return "remote.errSessionIdleClosed";
    case "session_expired":
    case "session_hard_expired":
    case "grace_window_expired":
    case "pause_window_expired":
    case "max_resumes_exceeded":
      return "remote.errSessionExpired";
    default:
      return "remote.errGeneric";
  }
}

export type RemoteWakeErrorMessageKey =
  | "remote.errMacosShutdown"
  | "remote.errWolMacMissing"
  | "remote.errWolDisabled"
  | "remote.errWolContainerRelay"
  | "remote.errRateLimited"
  | "remote.errWakeSendFailed"
  | "remote.errWakeCancelled"
  | "remote.errAgentTimeout"
  | "remote.errRemoteOffline"
  | "remote.errRelayUnreachable"
  | "remote.errStepUpCancelled"
  | "remote.errNetworkTimeout"
  | "remote.errWolTimeout"
  | "remote.errGeneric";

export function resolveWakeErrorMessageKey(
  error?: string,
  hint?: string,
  os?: string
): RemoteWakeErrorMessageKey {
  if (
    hint === "macos_shutdown_not_wakeable" ||
    (os === "macos" && (error === "wol_no_response" || error === "network_timeout"))
  ) {
    return "remote.errMacosShutdown";
  }
  if (error === "wol_mac_not_configured" || hint === "configure_wol_mac") {
    return "remote.errWolMacMissing";
  }
  if (error === "wol_module_disabled") {
    return "remote.errWolDisabled";
  }
  if (error === "wol_no_lan_relay_in_container" || hint === "configure_lan_wol_relay") {
    return "remote.errWolContainerRelay";
  }
  if (error === "rate_limited") {
    return "remote.errRateLimited";
  }
  if (error === "wol_send_failed") {
    return "remote.errWakeSendFailed";
  }
  if (error === "cancelled") {
    return "remote.errWakeCancelled";
  }
  if (error === "agent_timeout") {
    return "remote.errAgentTimeout";
  }
  if (error === "agent_ready_remote_offline" || error === "remote_service_timeout") {
    return "remote.errRemoteOffline";
  }
  if (error === "relay_unreachable" || error === "no_wol_relay") {
    return "remote.errRelayUnreachable";
  }
  if (error === "step_up_required" || error === "step_up_cancelled") {
    return "remote.errStepUpCancelled";
  }
  if (error === "network_timeout") {
    return "remote.errNetworkTimeout";
  }
  if (error === "wol_no_response" || error === "timeout") {
    return "remote.errWolTimeout";
  }
  return "remote.errGeneric";
}
