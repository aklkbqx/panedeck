use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use crate::config::find_workspace_root;

use super::client::PaneDeckClient;
use super::models::{MatchedProfileInfo, ProfileBrief, ProfileInputBrief, ProfileRecord};

fn collect_yaml_files(dir: &Path, depth_remaining: usize, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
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
            out.push(path);
        } else if ft.is_dir() && depth_remaining > 0 {
            let hidden = ent
                .file_name()
                .to_str()
                .map(|n| n.starts_with('.'))
                .unwrap_or(false);
            if !hidden {
                collect_yaml_files(&path, depth_remaining - 1, out);
            }
        }
    }
}

fn parse_flat_yaml(raw: &str) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let Some((k, v)) = trimmed.split_once(':') else {
            continue;
        };
        let key = k.trim();
        let val = v.trim().trim_matches('"').trim_matches('\'');
        if !key.is_empty() {
            map.insert(key.to_string(), val.to_string());
        }
    }
    map
}

fn parse_inputs_field(raw: &str) -> Vec<ProfileInputBrief> {
    raw.split(',')
        .filter_map(|item| {
            let parts: Vec<&str> = item.split('|').map(str::trim).collect();
            if parts.len() < 3 {
                return None;
            }
            let val = panedeck_hw::parse_vcp_u16(parts[2])?;
            Some(ProfileInputBrief {
                id: parts[0].to_string(),
                label: parts[1].to_string(),
                hex: parts[2].to_string(),
                value: val,
            })
        })
        .collect()
}

fn parse_profile_file(path: &Path) -> Option<ProfileRecord> {
    let raw = fs::read_to_string(path).ok()?;
    let kv = parse_flat_yaml(&raw);
    let id = kv.get("id")?.trim().to_string();
    if id.is_empty() {
        return None;
    }
    let display_name = kv
        .get("displayName")
        .cloned()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| id.clone());
    Some(ProfileRecord {
        id,
        display_name,
        vendor: kv.get("vendor").cloned().unwrap_or_default(),
        edid_pnp: kv.get("edidPnp").cloned().unwrap_or_default(),
        aspect_ratio: kv.get("aspectRatio").cloned().unwrap_or_default(),
        native_width: kv
            .get("nativeWidth")
            .and_then(|s| s.parse::<u32>().ok())
            .unwrap_or(0),
        native_height: kv
            .get("nativeHeight")
            .and_then(|s| s.parse::<u32>().ok())
            .unwrap_or(0),
        verified: kv
            .get("verified")
            .map(|s| s.eq_ignore_ascii_case("true"))
            .unwrap_or(false),
        pbp_vcp: kv.get("pbpVcp").cloned().unwrap_or_default(),
        inputs: kv
            .get("inputs")
            .map(|s| parse_inputs_field(s))
            .unwrap_or_default(),
    })
}

fn match_local_profile(
    client: &PaneDeckClient,
    profiles: &[ProfileRecord],
) -> Option<MatchedProfileInfo> {
    let disps = client.list_displays().ok()?;
    let primary = disps
        .iter()
        .find(|d| !d.builtin && d.is_main)
        .or_else(|| disps.iter().find(|d| !d.builtin))
        .or_else(|| disps.first())?;
    let pnp = primary.edid_pnp.as_deref().unwrap_or("");
    let name_low = primary.name.to_ascii_lowercase();

    let found = profiles.iter().find(|p| {
        !pnp.is_empty()
            && p.edid_pnp.eq_ignore_ascii_case(pnp)
            && (p.native_width == 0 || Some(p.native_width) == primary.pixel_width)
    })
    .or_else(|| {
        profiles.iter().find(|p| {
            !p.display_name.is_empty()
                && !name_low.is_empty()
                && p.display_name.to_ascii_lowercase().contains(&name_low)
        })
    })?;

    Some(MatchedProfileInfo {
        tier: if found.verified { 1 } else { 2 },
        confidence: if !pnp.is_empty() && found.edid_pnp.eq_ignore_ascii_case(pnp) {
            92
        } else {
            75
        },
        match_reason: format!("Local EDID/display match ({})", found.id),
        profile: Some(ProfileBrief {
            id: found.id.clone(),
            display_name: found.display_name.clone(),
            vendor: found.vendor.clone(),
            edid_pnp: found.edid_pnp.clone(),
            aspect_ratio: found.aspect_ratio.clone(),
            verified: found.verified,
        }),
    })
}

pub fn load_workspace_profiles(
    client: &PaneDeckClient,
) -> Result<(Vec<ProfileRecord>, Option<MatchedProfileInfo>), String> {
    let root = find_workspace_root().ok_or_else(|| {
        "Unable to locate profiles/ directory; start the PaneDeck daemon or set PANEDECK_ROOT."
            .to_string()
    })?;
    let profiles_dir = root.join("profiles");
    if !profiles_dir.is_dir() {
        return Err(format!(
            "Profiles directory not found at {}",
            profiles_dir.display()
        ));
    }
    let mut files = Vec::new();
    collect_yaml_files(&profiles_dir, 3, &mut files);
    files.sort();
    let mut records: Vec<ProfileRecord> = files
        .iter()
        .filter_map(|p| parse_profile_file(p))
        .collect();
    records.sort_by(|a, b| a.id.cmp(&b.id));
    let matched = match_local_profile(client, &records);
    Ok((records, matched))
}
