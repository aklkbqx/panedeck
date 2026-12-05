use std::env;
use std::fs;
use std::path::{Path, PathBuf};

pub fn has_explicit_url(cli_url: Option<&str>) -> bool {
    if cli_url.map(str::trim).is_some_and(|s| !s.is_empty()) {
        return true;
    }
    for var in ["PANEDECK_LOCAL_URL", "PANEDECK_URL"] {
        if env::var(var)
            .ok()
            .map(|v| !v.trim().is_empty())
            .unwrap_or(false)
        {
            return true;
        }
    }
    false
}

pub fn resolve_base_url(cli_url: Option<&str>) -> String {
    if let Some(u) = cli_url.map(str::trim).filter(|s| !s.is_empty()) {
        return u.trim_end_matches('/').to_string();
    }
    for var in ["PANEDECK_LOCAL_URL", "PANEDECK_URL"] {
        if let Ok(u) = env::var(var) {
            let trimmed = u.trim();
            if !trimmed.is_empty() {
                return trimmed.trim_end_matches('/').to_string();
            }
        }
    }
    let port = env::var("PORT")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
        .unwrap_or_else(|| "3190".to_string());
    format!("http://127.0.0.1:{port}")
}

pub fn is_loopback_http_url(url: &str) -> bool {
    let low = url.trim().to_ascii_lowercase();
    let rest = low
        .strip_prefix("http://")
        .or_else(|| low.strip_prefix("https://"))
        .unwrap_or("");
    let host = rest.split('/').next().unwrap_or("");
    host == "127.0.0.1"
        || host.starts_with("127.0.0.1:")
        || host == "localhost"
        || host.starts_with("localhost:")
        || host == "[::1]"
        || host.starts_with("[::1]:")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AutoCandidate {
    pub url: String,
    pub is_public_host_fallback: bool,
}

pub fn candidate_auto_probes(primary_url: &str) -> Vec<AutoCandidate> {
    let explicit_daemon = read_configured_explicit_daemon_url();
    let public_host = read_configured_public_host();
    candidate_auto_probes_with_sources(primary_url, explicit_daemon.as_deref(), public_host.as_deref())
}

pub fn candidate_auto_probes_with_sources(
    primary_url: &str,
    explicit_daemon_url: Option<&str>,
    public_host_fallback: Option<&str>,
) -> Vec<AutoCandidate> {
    let mut out: Vec<AutoCandidate> = Vec::new();
    let push_valid = |list: &mut Vec<AutoCandidate>, raw: &str, is_public_host_fallback: bool| {
        let clean = raw.trim().trim_end_matches('/');
        let low = clean.to_ascii_lowercase();
        if (low.starts_with("https://") || low.starts_with("http://"))
            && !list.iter().any(|u| u.url.eq_ignore_ascii_case(clean))
        {
            list.push(AutoCandidate {
                url: clean.to_string(),
                is_public_host_fallback,
            });
        }
    };
    let has_explicit_port = env::var("PORT")
        .ok()
        .map(|s| !s.trim().is_empty() && s.trim().bytes().all(|b| b.is_ascii_digit()))
        .unwrap_or(false);
    // Honor explicit config.json `daemonUrl` before probing loopback defaults (unless PORT is set).
    if !has_explicit_port {
        if let Some(d) = explicit_daemon_url {
            push_valid(&mut out, d, false);
        }
    }
    push_valid(&mut out, primary_url, false);
    if !has_explicit_port {
        for fallback in ["http://127.0.0.1:3190", "http://127.0.0.1:3191"] {
            push_valid(&mut out, fallback, false);
        }
    }
    if let Some(pub_url) = public_host_fallback {
        push_valid(&mut out, pub_url, true);
    }
    out
}

#[cfg(test)]
pub fn candidate_auto_urls_with_configured(
    primary_url: &str,
    configured_fallback: Option<&str>,
) -> Vec<String> {
    candidate_auto_urls_with_sources(primary_url, None, configured_fallback)
}

#[cfg(test)]
pub fn candidate_auto_urls_with_sources(
    primary_url: &str,
    explicit_daemon_url: Option<&str>,
    public_host_fallback: Option<&str>,
) -> Vec<String> {
    candidate_auto_probes_with_sources(primary_url, explicit_daemon_url, public_host_fallback)
        .into_iter()
        .map(|c| c.url)
        .collect()
}

pub fn resolve_home_dir() -> PathBuf {
    if let Ok(h) = env::var("HOME") {
        let trimmed = h.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    #[cfg(target_os = "windows")]
    if let Ok(h) = env::var("USERPROFILE") {
        let trimmed = h.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    PathBuf::from(".")
}

pub fn resolve_config_dir() -> PathBuf {
    if let Ok(override_dir) = env::var("PANEDECK_CONFIG_DIR") {
        let trimmed = override_dir.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Ok(app_data) = env::var("APPDATA") {
            let trimmed = app_data.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed).join("PaneDeck");
            }
        }
        return resolve_home_dir()
            .join("AppData")
            .join("Roaming")
            .join("PaneDeck");
    }
    #[cfg(not(target_os = "windows"))]
    {
        if let Ok(xdg) = env::var("XDG_CONFIG_HOME") {
            let trimmed = xdg.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed).join("panedeck");
            }
        }
        resolve_home_dir().join(".config").join("panedeck")
    }
}

pub fn resolve_config_path() -> PathBuf {
    if let Ok(override_path) = env::var("PANEDECK_CONFIG_PATH") {
        let trimmed = override_path.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    resolve_config_dir().join("config.json")
}

/// Checks `resolve_config_dir()/web.token` first (honoring `PANEDECK_CONFIG_DIR` / `XDG_CONFIG_HOME`),
/// then falls back to legacy `$HOME/.config/panedeck/web.token` if present.
pub fn resolve_token_path() -> PathBuf {
    let cfg_token = resolve_config_dir().join("web.token");
    if cfg_token.exists() {
        return cfg_token;
    }
    let home_token = resolve_home_dir()
        .join(".config")
        .join("panedeck")
        .join("web.token");
    if home_token.exists() {
        return home_token;
    }
    cfg_token
}

pub fn load_token(cli_token: Option<&str>) -> Option<String> {
    if let Some(t) = cli_token.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(t.to_string());
    }
    for var in ["PANEDECK_WEB_TOKEN", "PANEDECK_TOKEN", "DISPLAY_CONTROL_TOKEN"] {
        if let Ok(t) = env::var(var) {
            let trimmed = t.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    let path = resolve_token_path();
    fs::read_to_string(path)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// Returns `Some("0644")` if a Unix token file is group/world-readable (`mode & 0o077 != 0`).
pub fn token_file_permissions_warning(path: &Path) -> Option<String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let meta = fs::metadata(path).ok()?;
        let mode = meta.permissions().mode() & 0o777;
        if mode & 0o077 != 0 {
            return Some(format!("0{mode:o} (expected 0600)"));
        }
        None
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        None
    }
}

pub fn read_configured_public_host() -> Option<String> {
    let raw = fs::read_to_string(resolve_config_path()).ok()?;
    let val: serde_json::Value = serde_json::from_str(&raw).ok()?;
    val.get("publicHost")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
}

/// Reads optional explicit `daemonUrl` from local `config.json`.
pub fn read_configured_explicit_daemon_url() -> Option<String> {
    let raw = fs::read_to_string(resolve_config_path()).ok()?;
    let val: serde_json::Value = serde_json::from_str(&raw).ok()?;
    val.get("daemonUrl")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().trim_end_matches('/'))
        .filter(|s| {
            let low = s.to_ascii_lowercase();
            low.starts_with("https://") || low.starts_with("http://")
        })
        .map(ToString::to_string)
}

pub fn resolve_public_url_for(base_url: &str, explicit_url: bool) -> String {
    let clean_base = base_url.trim().trim_end_matches('/');
    if let Ok(u) = env::var("PANEDECK_PUBLIC_URL") {
        let trimmed = u.trim().trim_end_matches('/');
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    if let Ok(u) = env::var("PANEDECK_PUBLIC_ORIGIN") {
        let trimmed = u.trim().trim_end_matches('/');
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    // Never rewrite an explicit URL, a non-loopback Hub URL, or a local dev server (:3191)
    // onto a different remote `publicHost` from local config.json.
    if explicit_url || !is_loopback_http_url(clean_base) || clean_base.ends_with(":3191") {
        return clean_base.to_string();
    }
    if read_configured_explicit_daemon_url()
        .as_deref()
        .is_some_and(|d| !is_loopback_http_url(d))
    {
        return clean_base.to_string();
    }
    if let Some(host) = read_configured_public_host() {
        return host;
    }
    clean_base.to_string()
}

pub fn find_standalone_server_bin(dir: &Path) -> Option<PathBuf> {
    let name = if cfg!(target_os = "windows") {
        "panedeck-server.exe"
    } else {
        "panedeck-server"
    };
    let candidate = dir.join(name);
    if candidate.is_file() {
        return Some(candidate);
    }
    let nested = dir.join("libexec").join("panedeck").join(name);
    if nested.is_file() {
        return Some(nested);
    }
    None
}

pub fn is_valid_workspace_root(dir: &Path) -> bool {
    dir.join("backend").join("src").join("index.ts").exists()
        || (dir.join("profiles").is_dir() && dir.join("backend").is_dir())
        || find_standalone_server_bin(dir).is_some()
        || (dir.join("profiles").is_dir() && dir.join("config.default.json").is_file())
}

pub fn find_workspace_root() -> Option<PathBuf> {
    if let Ok(root) = env::var("PANEDECK_ROOT") {
        let p = PathBuf::from(root.trim());
        if p.is_dir() {
            return Some(fs::canonicalize(&p).unwrap_or(p));
        }
    }
    if let Ok(exe) = env::current_exe() {
        if let Some(bin_dir) = exe.parent() {
            for candidate in [
                bin_dir.join("..").join("libexec").join("panedeck"),
                bin_dir.join("..").join("libexec"),
                bin_dir.join("..").join(".."),
                bin_dir.join(".."),
                bin_dir.to_path_buf(),
            ] {
                if is_valid_workspace_root(&candidate) {
                    return Some(fs::canonicalize(&candidate).unwrap_or(candidate));
                }
            }
        }
    }
    if let Ok(cwd) = env::current_dir() {
        let mut cur: Option<&Path> = Some(cwd.as_path());
        while let Some(dir) = cur {
            if is_valid_workspace_root(dir) {
                let found = dir.to_path_buf();
                return Some(fs::canonicalize(&found).unwrap_or(found));
            }
            cur = dir.parent();
        }
    }
    None
}

/// Resolves an absolute path to `bun` so launchd/systemd/schtasks services do not rely on a minimal PATH.
pub fn find_bun_binary() -> String {
    if let Ok(custom) = env::var("PANEDECK_BUN_BIN") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() && Path::new(trimmed).is_file() {
            return trimmed.to_string();
        }
    }
    let exe_name = if cfg!(target_os = "windows") { "bun.exe" } else { "bun" };
    if let Some(paths) = env::var_os("PATH") {
        for dir in env::split_paths(&paths) {
            let cand = dir.join(exe_name);
            if cand.is_file() {
                return cand.display().to_string();
            }
        }
    }
    let home = resolve_home_dir();
    let fallbacks = [
        home.join(".bun").join("bin").join(exe_name),
        PathBuf::from("/opt/homebrew/bin").join(exe_name),
        PathBuf::from("/usr/local/bin").join(exe_name),
    ];
    for cand in fallbacks {
        if cand.is_file() {
            return cand.display().to_string();
        }
    }
    exe_name.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_cli_override_and_strips_trailing_slash() {
        assert_eq!(
            resolve_base_url(Some("http://127.0.0.1:4100/")),
            "http://127.0.0.1:4100"
        );
        assert!(has_explicit_url(Some("http://127.0.0.1:4100")));
    }

    #[test]
    fn cli_token_takes_precedence() {
        assert_eq!(load_token(Some("  abc123  ")).as_deref(), Some("abc123"));
    }

    #[test]
    fn candidate_urls_include_dev_and_configured_public_host_fallback() {
        let urls = candidate_auto_urls_with_configured(
            "http://127.0.0.1:3190/",
            Some("https://rig.example.com/"),
        );
        assert_eq!(urls[0], "http://127.0.0.1:3190");
        if env::var("PORT").is_err() {
            assert!(urls.contains(&"http://127.0.0.1:3191".to_string()));
        }
        assert!(urls.contains(&"https://rig.example.com".to_string()));

        // Invalid schemes must not be added
        let bad = candidate_auto_urls_with_configured("http://127.0.0.1:3190", Some("ftp://bad"));
        assert!(!bad.iter().any(|u| u.starts_with("ftp://")));
    }

    #[test]
    fn explicit_url_is_not_overridden_by_local_public_host() {
        if env::var("PANEDECK_PUBLIC_URL").is_err() && env::var("PANEDECK_PUBLIC_ORIGIN").is_err() {
            assert_eq!(
                resolve_public_url_for("http://192.168.1.99:3190/", true),
                "http://192.168.1.99:3190"
            );
            // Non-loopback Hub URL and local dev :3191 must never be rewritten to a different publicHost
            assert_eq!(
                resolve_public_url_for("https://rig.example.com/", false),
                "https://rig.example.com"
            );
            assert_eq!(
                resolve_public_url_for("http://127.0.0.1:3191/", false),
                "http://127.0.0.1:3191"
            );
        }
        let with_daemon = candidate_auto_urls_with_sources(
            "http://127.0.0.1:3190",
            Some("https://hub.example.com/"),
            Some("https://fallback.example.com/"),
        );
        if env::var("PORT").is_err() {
            assert_eq!(with_daemon[0], "https://hub.example.com");
            assert_eq!(with_daemon.last().unwrap(), "https://fallback.example.com");
        }
    }
}
