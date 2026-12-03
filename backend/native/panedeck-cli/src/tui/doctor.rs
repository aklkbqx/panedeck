use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Cell, Paragraph, Row, Table, Wrap};
use ratatui::Frame;

use crate::transport::DoctorReport;
use crate::tui::app::AppState;
use crate::tui::widgets::panel_block;
use crate::ui::theme::TuiTheme;

pub fn render_doctor_view(frame: &mut Frame, area: Rect, state: &AppState) {
    let theme = &state.theme;
    let Some(doc) = &state.doctor else {
        let msg = if state.loading {
            "  Running non-mutating hardware & daemon diagnostics…"
        } else {
            "  Press [r] to run live diagnostics (panedeck doctor)."
        };
        frame.render_widget(
            Paragraph::new(Line::from(Span::styled(msg, Style::default().fg(theme.muted))))
                .block(panel_block("PaneDeck Doctor ([r] Re-run)", theme)),
            area,
        );
        return;
    };

    let hint_h = if doc.hints.is_empty() { 4 } else { (doc.hints.len() as u16 + 3).min(8) };
    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Min(8), Constraint::Length(hint_h)])
        .split(area);

    render_doctor_table(frame, chunks[0], doc, theme);
    render_doctor_hints(frame, chunks[1], doc, theme);
}

fn status_cell(ok: bool, warn: bool, label: &str, theme: &TuiTheme) -> Cell<'static> {
    let fg = if warn {
        theme.orange
    } else if ok {
        theme.emerald
    } else {
        theme.crimson
    };
    let dot = if warn { "▲" } else if ok { "●" } else { "○" };
    Cell::from(format!("{dot} {label}")).style(Style::default().fg(fg).add_modifier(Modifier::BOLD))
}

fn doctor_row(
    label: &'static str,
    status: Cell<'static>,
    detail: String,
    detail_fg: ratatui::style::Color,
    theme: &TuiTheme,
) -> Row<'static> {
    Row::new(vec![
        Cell::from(label).style(Style::default().fg(theme.text)),
        status,
        Cell::from(detail).style(Style::default().fg(detail_fg)),
    ])
}

fn display_status_pair(doc: &DoctorReport, theme: &TuiTheme) -> (Cell<'static>, String) {
    let detail = match (&doc.primary_display_name, &doc.primary_display_transport) {
        (Some(name), Some(tr)) => format!("{} display(s) · {name} ({tr})", doc.display_count),
        _ if doc.display_probe_error.is_some() => doc.display_probe_error.clone().unwrap_or_default(),
        _ => format!("{} display(s)", doc.display_count),
    };
    let cell = if doc.display_probe_error.is_some() {
        status_cell(false, false, "ERROR", theme)
    } else if doc.primary_ddc_supported == Some(true) {
        status_cell(true, false, "DDC/CI", theme)
    } else if doc.display_count > 0 {
        status_cell(false, true, "SW-GAMMA", theme)
    } else {
        status_cell(false, true, "NONE", theme)
    };
    (cell, detail)
}

fn build_doctor_rows(doc: &DoctorReport, theme: &TuiTheme) -> Vec<Row<'static>> {
    let daemon_cell = if doc.daemon_reachable && doc.daemon_auth_ok {
        status_cell(true, false, "ONLINE", theme)
    } else if doc.daemon_reachable {
        status_cell(false, false, "AUTH ERR", theme)
    } else if doc.transport_mode == "sim" {
        status_cell(true, false, "SIM", theme)
    } else if doc.transport_mode == "daemon" {
        status_cell(false, false, "OFFLINE", theme)
    } else {
        status_cell(false, true, "DIRECT", theme)
    };
    let (disp_cell, disp_detail) = display_status_pair(doc, theme);
    let tok_cell = if !doc.token_exists {
        status_cell(false, true, "MISSING", theme)
    } else if doc.token_permissions_warning.is_some() {
        status_cell(false, true, "WEAK MODE", theme)
    } else {
        status_cell(true, false, "OK (0600)", theme)
    };

    let mut rows = vec![
        doctor_row("Platform", status_cell(true, false, "OK", theme), format!("{} ({}) · v{}", doc.platform, doc.arch, doc.version), theme.muted, theme),
        doctor_row("panedeck-hw", status_cell(doc.hw_worker_embedded, false, if doc.hw_worker_embedded { "READY" } else { "ERR" }, theme), "Embedded native worker · 0x04-0x0A, 0xB0 blocked".to_string(), theme.muted, theme),
        doctor_row("Daemon HTTP/SSE", daemon_cell, doc.base_url.clone(), theme.sky, theme),
        doctor_row("Displays", disp_cell, disp_detail, theme.text, theme),
        doctor_row("User Config", status_cell(doc.config_exists, !doc.config_exists, if doc.config_exists { "FOUND" } else { "DEFAULT" }, theme), doc.config_path.clone(), theme.muted, theme),
        doctor_row("Web Token", tok_cell, doc.token_path.clone(), theme.muted, theme),
        doctor_row("CC0 Profiles", status_cell(doc.profiles_count > 0, doc.profiles_count == 0, if doc.profiles_count > 0 { "LOADED" } else { "NONE" }, theme), format!("{} monitor profile(s)", doc.profiles_count), theme.muted, theme),
    ];

    if doc.daemon_auth_ok {
        let cell = status_cell(
            true,
            false,
            if doc.remote_active_sessions > 0 { "ACTIVE" } else { "IDLE" },
            theme,
        );
        let detail = format!(
            "{}/{} hosts online · {}/{} remote · gw {}",
            doc.hosts_online, doc.hosts_total, doc.remote_active_sessions, doc.remote_max_sessions,
            if doc.remote_gateway_configured { "ready" } else { "unset" }
        );
        rows.push(doctor_row("Hosts & Remote", cell, detail, theme.muted, theme));
        if let Some(ref terr) = doc.daemon_telemetry_error {
            rows.push(doctor_row(
                "Daemon Telemetry",
                status_cell(false, true, "WARN", theme),
                terr.clone(),
                theme.orange,
                theme,
            ));
        }
    }
    rows
}

fn render_doctor_table(frame: &mut Frame, area: Rect, doc: &DoctorReport, theme: &TuiTheme) {
    let hdr = Row::new(vec!["CHECK", "STATUS", "DETAIL"])
        .style(Style::default().fg(theme.muted).add_modifier(Modifier::BOLD));
    let tbl = Table::new(
        build_doctor_rows(doc, theme),
        [Constraint::Length(17), Constraint::Length(13), Constraint::Min(18)],
    )
    .header(hdr)
    .block(panel_block("System & Hardware Diagnostics ([r] Re-run)", theme));
    frame.render_widget(tbl, area);
}

fn render_doctor_hints(frame: &mut Frame, area: Rect, doc: &DoctorReport, theme: &TuiTheme) {
    let mut lines: Vec<Line> = doc
        .hints
        .iter()
        .map(|h| {
            Line::from(vec![
                Span::styled("  ▸ ", Style::default().fg(theme.amber)),
                Span::styled(h.as_str(), Style::default().fg(theme.text)),
            ])
        })
        .collect();
    lines.push(Line::from(vec![
        Span::styled("  OS: ", Style::default().fg(theme.muted)),
        Span::styled(doc.os_remote_hint.as_str(), Style::default().fg(theme.sky)),
    ]));
    frame.render_widget(
        Paragraph::new(lines)
            .wrap(Wrap { trim: true })
            .block(panel_block("Actionable Hints", theme)),
        area,
    );
}
