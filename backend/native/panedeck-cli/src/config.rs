use std::env;
use std::fs;
use std::path::{Path, PathBuf};

pub fn resolve_base_url(cli_url: Option<&str>) -> String {
    if let Some(u) = cli_url.map(str::trim).filter(|s| !s.is_empty()) {
        return u.trim_end_matches('/').to_string();
    }
    if let Ok(u) = env::var("PANEDECK_LOCAL_URL") {
        let trimmed = u.trim();
        if !trimmed.is_empty() {
            return trimmed.trim_end_matches('/').to_string();
        }
    }
    let port = env::var("PORT")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
        .unwrap_or_else(|| "3190".to_string());
    format!("http://127.0.0.1:{port}")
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

/// Backend writes `web.token` to `$HOME/.config/panedeck/web.token`; check that first,
/// then fall back to the OS config directory.
pub fn resolve_token_path() -> PathBuf {
    let home_token = resolve_home_dir()
        .join(".config")
        .join("panedeck")
        .join("web.token");
    if home_token.exists() {
        return home_token;
    }
    let cfg_token = resolve_config_dir().join("web.token");
    if cfg_token.exists() {
        return cfg_token;
    }
    home_token
}

pub fn load_token(cli_token: Option<&str>) -> Option<String> {
    if let Some(t) = cli_token.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(t.to_string());
    }
    if let Ok(t) = env::var("PANEDECK_WEB_TOKEN") {
        let trimmed = t.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    let path = resolve_token_path();
    fs::read_to_string(path)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

pub fn read_configured_public_host() -> Option<String> {
    let raw = fs::read_to_string(resolve_config_path()).ok()?;
    let val: serde_json::Value = serde_json::from_str(&raw).ok()?;
    val.get("publicHost")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
}

pub fn resolve_public_url(base_url: &str) -> String {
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
    if let Some(host) = read_configured_public_host() {
        return host;
    }
    base_url.trim_end_matches('/').to_string()
}

pub fn is_valid_workspace_root(dir: &Path) -> bool {
    dir.join("backend").join("src").join("index.ts").exists()
        || (dir.join("profiles").is_dir() && dir.join("backend").is_dir())
}

pub fn find_workspace_root() -> Option<PathBuf> {
    if let Ok(root) = env::var("PANEDECK_ROOT") {
        let p = PathBuf::from(root.trim());
        if p.is_dir() {
            return Some(p);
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
                    return Some(candidate);
                }
            }
        }
    }
    if let Ok(cwd) = env::current_dir() {
        let mut cur: Option<&Path> = Some(cwd.as_path());
        while let Some(dir) = cur {
            if is_valid_workspace_root(dir) {
                return Some(dir.to_path_buf());
            }
            cur = dir.parent();
        }
    }
    None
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
    }

    #[test]
    fn cli_token_takes_precedence() {
        assert_eq!(load_token(Some("  abc123  ")).as_deref(), Some("abc123"));
    }
}
