use std::fs;
use std::path::Path;

use crate::config::{
    find_workspace_root, resolve_config_path, resolve_token_path, token_file_permissions_warning,
};

use super::client::PaneDeckClient;
use super::models::{DoctorReport, TransportMode};

pub fn os_remote_readiness_hint() -> &'static str {
    #[cfg(target_os = "linux")]
    {
        if fs::OpenOptions::new().write(true).open("/dev/uinput").is_ok() {
            "Linux /dev/uinput writable · run `panedeck udev` for i2c/hidraw"
        } else {
            "Linux /dev/uinput not writable — run `panedeck udev` for Touchpad-Only + DDC"
        }
    }
    #[cfg(target_os = "macos")]
    {
        "macOS: grant Screen Recording + Accessibility TCC permissions for Sunshine / Touchpad-Only"
    }
    #[cfg(target_os = "windows")]
    {
        "Windows: run Apollo as Session-0 Windows Service & disable Fast Startup for S5 WoL"
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        "Configure remote host daemon and Wake-on-LAN MAC in PaneDeck Settings"
    }
}

fn count_yaml_profiles(dir: &Path) -> usize {
    count_yaml_profiles_bounded(dir, 3)
}

fn count_yaml_profiles_bounded(dir: &Path, depth_remaining: usize) -> usize {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    let mut total = 0usize;
    for ent in entries.flatten() {
        let Ok(ft) = ent.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        let path = ent.path();
        if ft.is_file()
            && matches!(
                path.extension().and_then(|s| s.to_str()),
                Some("yaml" | "yml")
            )
        {
            total += 1;
        } else if ft.is_dir() && depth_remaining > 0 {
            let hidden = ent
                .file_name()
                .to_str()
                .map(|n| n.starts_with('.'))
                .unwrap_or(false);
            if !hidden {
                total += count_yaml_profiles_bounded(&path, depth_remaining - 1);
            }
        }
    }
    total
}

impl PaneDeckClient {
    /// Collects a full, non-mutating hardware/daemon/security diagnostics report.
    /// Reused by both `panedeck doctor` CLI and the TUI `[D] Doctor` view. Never contains raw tokens.
    pub fn fetch_doctor(&self) -> DoctorReport {
        let cfg_path = resolve_config_path();
        let tok_path = resolve_token_path();
        let tok_exists = tok_path.exists();
        let tok_perm_warn = if tok_exists {
            token_file_permissions_warning(&tok_path)
        } else {
            None
        };
        let root = find_workspace_root();
        let profile_count = root
            .as_ref()
            .map(|r| count_yaml_profiles(&r.join("profiles")))
            .unwrap_or(0);

        let info_raw = panedeck_hw::dispatch_once(&["info".to_string()], false);
        let hw_ok = info_raw.contains("\"ok\":true");
        let daemon_reachable = self.is_daemon_reachable();
        let auth_error = self.auth_error().map(ToString::to_string);
        let daemon_auth_ok = daemon_reachable && auth_error.is_none();

        let should_probe_displays =
            !matches!(self.mode(), TransportMode::Daemon { .. }) || daemon_auth_ok;
        let (
            display_count,
            primary_display_name,
            primary_display_transport,
            primary_ddc_supported,
            display_probe_error,
        ) = if should_probe_displays {
            match self.list_displays() {
                Ok(disps) => {
                    let primary = disps
                        .iter()
                        .find(|d| !d.builtin && d.is_main)
                        .or_else(|| disps.iter().find(|d| !d.builtin))
                        .or_else(|| disps.first());
                    (
                        disps.len(),
                        primary.map(|d| d.name.clone()),
                        primary.map(|d| d.transport.clone()),
                        primary.map(|d| d.ddc_supported),
                        None,
                    )
                }
                Err(e) => (0, None, None, None, Some(e)),
            }
        } else {
            (0, None, None, None, None)
        };

        let mut hosts_total = 0;
        let mut hosts_online = 0;
        let mut hosts_remote_ready = 0;
        let mut remote_active_sessions = 0;
        let mut remote_max_sessions = 2;
        let mut remote_gateway_configured = false;
        let mut daemon_telemetry_error: Option<String> = None;

        if daemon_auth_ok && matches!(self.mode(), TransportMode::Daemon { .. }) {
            match self.hosts_status() {
                Ok(map) => {
                    hosts_total = map.len();
                    hosts_online = map.values().filter(|h| h.power_state == "online").count();
                    hosts_remote_ready = map.values().filter(|h| h.remote_ready).count();
                }
                Err(e) => {
                    daemon_telemetry_error = Some(format!("hosts_status: {e}"));
                }
            }
            match self.remote_sessions_envelope() {
                Ok((s, max_s, gw)) => {
                    remote_active_sessions = s.len();
                    remote_max_sessions = max_s;
                    remote_gateway_configured = gw;
                }
                Err(e) => {
                    if daemon_telemetry_error.is_none() {
                        daemon_telemetry_error = Some(format!("remote_sessions: {e}"));
                    }
                }
            }
        }

        let mut hints = Vec::new();
        if let Some(ref err) = auth_error {
            hints.push(format!(
                "Daemon reachable at {} but auth failed ({err}) — verify {} or pass --token",
                self.configured_url(),
                tok_path.display()
            ));
        } else if !daemon_reachable && matches!(self.mode(), TransportMode::Daemon { .. }) {
            hints.push(format!(
                "Daemon unreachable at {} — verify daemon is running or pass --direct for local hardware.",
                self.configured_url()
            ));
        } else if !daemon_reachable && !matches!(self.mode(), TransportMode::Sim) {
            hints.push(
                "Daemon offline (Direct mode active) — start with `fleet up --profile backend -d` or `panedeck service install`."
                    .to_string(),
            );
        }
        if let Some(ref perm) = tok_perm_warn {
            hints.push(format!(
                "Tighten token permissions ({perm}): chmod 600 {}",
                tok_path.display()
            ));
        }
        if primary_ddc_supported == Some(false) {
            hints.push(
                "Primary monitor does not answer DDC/CI — `panedeck brightness` automatically uses software-gamma dimming."
                    .to_string(),
            );
        }
        if let Some(ref derr) = display_probe_error {
            hints.push(format!("Display probe failed: {derr}"));
        }
        if let Some(ref terr) = daemon_telemetry_error {
            hints.push(format!("Daemon telemetry check failed: {terr}"));
        }

        DoctorReport {
            version: env!("CARGO_PKG_VERSION").to_string(),
            platform: std::env::consts::OS.to_string(),
            arch: std::env::consts::ARCH.to_string(),
            transport_mode: self.mode().label().to_string(),
            base_url: self.configured_url().to_string(),
            daemon_reachable,
            daemon_auth_ok,
            auth_error,
            hw_worker_embedded: hw_ok,
            config_path: cfg_path.display().to_string(),
            config_exists: cfg_path.exists(),
            token_path: tok_path.display().to_string(),
            token_exists: tok_exists,
            token_permissions_warning: tok_perm_warn,
            workspace_root: root.map(|r| r.display().to_string()),
            profiles_count: profile_count,
            display_count,
            primary_display_name,
            primary_display_transport,
            primary_ddc_supported,
            display_probe_error,
            remote_gateway_configured,
            remote_active_sessions,
            remote_max_sessions,
            hosts_total,
            hosts_online,
            hosts_remote_ready,
            daemon_telemetry_error,
            os_remote_hint: os_remote_readiness_hint().to_string(),
            hints,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_nested_vendor_yaml_profiles_with_depth_bound() {
        let base = std::env::temp_dir().join(format!("panedeck-prof-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(base.join("philips")).unwrap();
        fs::create_dir_all(base.join("dell")).unwrap();
        fs::create_dir_all(base.join("a/b/c/d")).unwrap();
        fs::write(base.join("top.yml"), "id: top\n").unwrap();
        fs::write(base.join("philips/499p9h.yaml"), "id: phl\n").unwrap();
        fs::write(base.join("dell/u2723qe.yaml"), "id: del\n").unwrap();
        fs::write(base.join("dell/README.md"), "ignore\n").unwrap();
        fs::write(base.join("a/b/c/d/too_deep.yaml"), "id: deep\n").unwrap();

        assert_eq!(count_yaml_profiles(&base), 3);
        let _ = fs::remove_dir_all(&base);
    }
}
