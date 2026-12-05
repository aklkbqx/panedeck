use serde_json::{json, Value};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

use crate::commands::emit_json;
use crate::http::{self, SseMessage};
use crate::transport::PaneDeckClient;
use crate::ui::theme::StylePalette;

#[allow(clippy::too_many_arguments)]
pub fn cmd_logs(
    client: &PaneDeckClient,
    level: Option<&str>,
    category: Option<&str>,
    search: Option<&str>,
    limit: usize,
    follow: bool,
    clear: bool,
    json_out: bool,
    palette: &StylePalette,
) -> Result<(), String> {
    if clear {
        let res = client.clear_logs()?;
        if json_out {
            emit_json(&res);
        } else {
            println!("{} Cleared PaneDeck event logs.", palette.emerald("✓"));
        }
        return Ok(());
    }

    let (entries, stats) = client.fetch_logs(level, category, search, limit)?;
    if json_out && !follow {
        emit_json(&json!({
            "ok": true,
            "entries": entries,
            "stats": stats,
        }));
        return Ok(());
    }

    let print_entry = |e: &crate::transport::LogEntry| {
        if json_out {
            if let Ok(line) = serde_json::to_string(e) {
                println!("{line}");
            }
            return;
        }
        let lvl = match e.level.as_str() {
            "error" => palette.crimson(&format!("{:<5}", e.level)),
            "warn" => palette.orange(&format!("{:<5}", e.level)),
            "debug" => palette.muted(&format!("{:<5}", e.level)),
            _ => palette.emerald(&format!("{:<5}", e.level)),
        };
        let ts_short = e.ts.get(11..19).unwrap_or(e.ts.as_str());
        let dur = e
            .duration_ms
            .map(|ms| format!(" ({ms}ms)"))
            .unwrap_or_default();
        let cat_padded = format!("{:<11}", e.category);
        println!(
            "  {}  {}  {}  {}{}",
            palette.muted(ts_short),
            lvl,
            palette.sky(&cat_padded),
            e.message,
            palette.muted(&dur)
        );
    };

    for e in entries.iter().rev() {
        print_entry(e);
    }

    if !follow {
        return Ok(());
    }

    let base_url = client
        .base_url()
        .ok_or_else(|| "Live SSE log streaming requires a running PaneDeck daemon.".to_string())?
        .to_string();
    let token = client.token().map(ToString::to_string);
    let stop = Arc::new(AtomicBool::new(false));
    let sub = http::spawn_sse_listener(base_url, token, stop);

    let level_filter = level
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    let cat_filter = category
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    let search_filter = search
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());

    let mut disconnected_warned = false;
    while let Ok(msg) = sub.recv() {
        match msg {
            SseMessage::Connected => {
                if disconnected_warned && !json_out {
                    eprintln!("{} Reconnected to SSE log stream.", palette.emerald("✓"));
                }
                disconnected_warned = false;
            }
            SseMessage::Disconnected => {
                if !disconnected_warned && !json_out {
                    eprintln!("{} SSE stream disconnected — retrying…", palette.orange("!"));
                    disconnected_warned = true;
                }
            }
            SseMessage::FatalError(err) => {
                return Err(format!("SSE stream failed: {err}"));
            }
            SseMessage::Event { event, data } => {
                if event == "log_entry" {
                    if let Some(entry) = parse_matching_log_entry(
                        &data,
                        level_filter.as_deref(),
                        cat_filter.as_deref(),
                        search_filter.as_deref(),
                    ) {
                        print_entry(&entry);
                    }
                    continue;
                }
                if !json_out && event != "connected" {
                    println!("  {} {} {}", palette.muted("sse"), palette.sky(&event), data);
                }
            }
        }
    }
    Ok(())
}

fn parse_matching_log_entry(
    data: &str,
    level_filter: Option<&str>,
    cat_filter: Option<&str>,
    search_filter: Option<&str>,
) -> Option<crate::transport::LogEntry> {
    let val = serde_json::from_str::<Value>(data).ok()?;
    let inner = val.get("entry").unwrap_or(&val);
    let entry = serde_json::from_value::<crate::transport::LogEntry>(inner.clone()).ok()?;
    if entry.id.is_empty() && entry.message.is_empty() && entry.action.is_empty() {
        return None;
    }
    if let Some(lf) = level_filter {
        if entry.level.to_ascii_lowercase() != lf {
            return None;
        }
    }
    if let Some(cf) = cat_filter {
        if entry.category.to_ascii_lowercase() != cf {
            return None;
        }
    }
    if let Some(sf) = search_filter {
        if !entry.message.to_ascii_lowercase().contains(sf)
            && !entry.action.to_ascii_lowercase().contains(sf)
        {
            return None;
        }
    }
    Some(entry)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unwraps_sse_log_entry_envelope_and_supports_bare_fallback() {
        let wrapped = r#"{"entry":{"id":"l-1","ts":"2026-12-03T07:00:00Z","level":"warn","category":"ddc","action":"vcp.set","ok":true,"message":"DDC retry succeeded"}}"#;
        let parsed = parse_matching_log_entry(wrapped, Some("warn"), Some("ddc"), Some("retry")).unwrap();
        assert_eq!(parsed.id, "l-1");
        assert_eq!(parsed.message, "DDC retry succeeded");
        assert!(parse_matching_log_entry(wrapped, Some("error"), None, None).is_none());

        let bare = r#"{"id":"l-2","ts":"2026-12-03T07:00:01Z","level":"info","category":"mode","action":"mode.switch","ok":true,"message":"Switched to split"}"#;
        let parsed_bare = parse_matching_log_entry(bare, None, Some("mode"), None).unwrap();
        assert_eq!(parsed_bare.id, "l-2");

        // Unrelated/empty payloads must not produce blank ghost log entries
        assert!(parse_matching_log_entry(r#"{"foo":"bar"}"#, None, None, None).is_none());
    }
}
