export type RemoteErrorMessageKey =
  | "remote.errSessionIdleClosed"
  | "remote.errSessionExpired"
  | "remote.errSessionTakeover"
  | "remote.errSessionRevoked"
  | "remote.killAll"
  | "remote.errClipNotSupported"
  | "remote.errClipRateLimited"
  | "remote.clipTooLarge"
  | "remote.clipFetchFailed"
  | "remote.errInputFailed"
  | "remote.errGeneric"
  | "remote.errHostOffline"
  | "remote.errSessionConflict"
  | "remote.errStepUpCancelled"
  | "remote.gatewayNotConfiguredHint"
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
  if (reason === "clipboard_rate_limited" || reason === "rate_limited") return "remote.errClipRateLimited";
  if (
    reason === "clipboard_too_large" ||
    reason === "clipboard_text_required" ||
    reason === "forbidden_control_char" ||
    reason === "invalid_clipboard_text"
  ) {
    return "remote.clipTooLarge";
  }
  if (reason === "clipboard_failed") return "remote.clipFetchFailed";
  if (
    reason === "input_dispatch_failed" ||
    reason === "input_rate_limited" ||
    reason === "agent_input_send_failed" ||
    reason === "touch_frame_unsupported_by_touchpad_agent" ||
    reason === "invalid_combo_codes"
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
