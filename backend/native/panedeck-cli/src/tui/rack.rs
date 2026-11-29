use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::Paragraph;
use ratatui::Frame;

use crate::tui::app::AppState;
use crate::tui::widgets::{horizontal_rule, panel_block, render_mode_chip, render_slider_rows};
use crate::ui::theme::{format_input_value, AMBER, DIM, EMERALD, MUTED, SKY, TEXT};

pub fn render_control_rack_pane(frame: &mut Frame, area: Rect, state: &AppState) {
    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(11),
            Constraint::Length(1),
            Constraint::Min(5),
            Constraint::Length(1),
            Constraint::Length(6),
        ])
        .split(area);

    render_picture_sliders(frame, chunks[0], state);
    horizontal_rule(frame, chunks[1]);
    render_displays_list(frame, chunks[2], state);
    horizontal_rule(frame, chunks[3]);
    render_presets_telemetry(frame, chunks[4], state);
}

fn render_picture_sliders(frame: &mut Frame, area: Rect, state: &AppState) {
    let bri = state
        .snapshot
        .ddc
        .values
        .get("0x10")
        .map(|v| (v.current, v.max.max(100)));
    let con = state
        .snapshot
        .ddc
        .values
        .get("0x12")
        .map(|v| (v.current, v.max.max(100)));
    let vol = state
        .snapshot
        .ddc
        .values
        .get("0x62")
        .map(|v| (v.current, v.max.max(100)));

    let slider_w = area.width.saturating_sub(2).max(16) as usize;
    let mut ps_lines = vec![
        Line::from(vec![
            Span::styled(
                "Picture & sound",
                Style::default().fg(TEXT).add_modifier(Modifier::BOLD),
            ),
            Span::styled("   Sync all", Style::default().fg(DIM)),
        ]),
        Line::from(""),
    ];
    ps_lines.extend(render_slider_rows("☀ Brightness [+/-]", bri, AMBER, slider_w, true));
    ps_lines.extend(render_slider_rows("◐ Contrast", con, TEXT, slider_w, false));
    ps_lines.extend(render_slider_rows("♪ Monitor speaker", vol, TEXT, slider_w, false));
    frame.render_widget(Paragraph::new(ps_lines), area);
}

fn render_displays_list(frame: &mut Frame, area: Rect, state: &AppState) {
    let mut disp_lines = vec![Line::from(vec![
        Span::styled("Displays", Style::default().fg(TEXT).add_modifier(Modifier::BOLD)),
        Span::styled("  [j/k] Select", Style::default().fg(DIM)),
    ])];
    if state.snapshot.displays.is_empty() {
        disp_lines.push(Line::from(Span::styled(
            "  No displays",
            Style::default().fg(MUTED),
        )));
    } else {
        for (i, d) in state.snapshot.displays.iter().enumerate() {
            let selected = i == state.selected_display;
            let res = match (d.pixel_width, d.pixel_height) {
                (Some(w), Some(h)) => format!("{w}×{h}"),
                _ => String::new(),
            };
            let ddc_tag = if d.ddc_supported { "DDC" } else { "SW" };
            disp_lines.push(Line::from(vec![
                Span::styled(
                    if selected { "▸ " } else { "  " },
                    Style::default().fg(if selected { AMBER } else { DIM }),
                ),
                Span::styled(
                    d.name.as_str(),
                    Style::default()
                        .fg(if selected { AMBER } else { TEXT })
                        .add_modifier(if selected {
                            Modifier::BOLD
                        } else {
                            Modifier::empty()
                        }),
                ),
                Span::styled(format!("  {res} [{ddc_tag}]"), Style::default().fg(MUTED)),
            ]));
        }
    }
    frame.render_widget(Paragraph::new(disp_lines), area);
}

fn render_presets_telemetry(frame: &mut Frame, area: Rect, state: &AppState) {
    let disp = state.snapshot.displays.get(state.selected_display);
    let pnp = disp
        .and_then(|d| d.edid_pnp.as_deref())
        .or(state.snapshot.display.edid_pnp.as_deref())
        .unwrap_or("-");
    let mod_hex = disp
        .and_then(|d| d.model_hex.as_deref())
        .or(state.snapshot.display.edid_product_code.as_deref())
        .unwrap_or("-");
    let input_str = state
        .snapshot
        .ddc
        .values
        .get("0x60")
        .map(|v| format_input_value(v.current))
        .unwrap_or_else(|| "-".into());
    let prof_str = state
        .snapshot
        .matched_profile
        .as_ref()
        .and_then(|m| m.profile.as_ref())
        .map(|p| p.display_name.clone())
        .unwrap_or_else(|| format!("{pnp} · {mod_hex}"));

    let preset_layout = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(1),
            Constraint::Length(3),
            Constraint::Min(2),
        ])
        .split(area);

    frame.render_widget(
        Paragraph::new(Line::from(Span::styled(
            "Presets & telemetry",
            Style::default().fg(TEXT).add_modifier(Modifier::BOLD),
        ))),
        preset_layout[0],
    );

    let pchips = Layout::default()
        .direction(Direction::Horizontal)
        .constraints([Constraint::Percentage(52), Constraint::Percentage(48)])
        .split(preset_layout[1]);
    render_mode_chip(frame, pchips[0], true, "", "Daylight Work");
    render_mode_chip(frame, pchips[1], false, "", "Late Night");

    let tel_lines = vec![
        Line::from(vec![
            Span::styled("Input: ", Style::default().fg(MUTED)),
            Span::styled(
                input_str,
                Style::default().fg(SKY).add_modifier(Modifier::BOLD),
            ),
            Span::styled("   EDID: ", Style::default().fg(MUTED)),
            Span::styled(format!("{pnp} {mod_hex}"), Style::default().fg(TEXT)),
        ]),
        Line::from(vec![
            Span::styled("Profile: ", Style::default().fg(MUTED)),
            Span::styled(prof_str, Style::default().fg(TEXT)),
            Span::styled(" · Guard ON", Style::default().fg(EMERALD)),
        ]),
    ];
    frame.render_widget(Paragraph::new(tel_lines), preset_layout[2]);
}

pub fn render_compact_overview(frame: &mut Frame, area: Rect, state: &AppState) {
    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(4),
            Constraint::Length(3),
            Constraint::Length(7),
            Constraint::Min(4),
        ])
        .split(area);

    let disp_items: Vec<Line> = state
        .snapshot
        .displays
        .iter()
        .enumerate()
        .map(|(i, d)| {
            let selected = i == state.selected_display;
            Line::from(vec![
                Span::styled(
                    if selected { "▸ " } else { "  " },
                    Style::default().fg(if selected { AMBER } else { DIM }),
                ),
                Span::styled(
                    d.name.as_str(),
                    Style::default().fg(if selected { AMBER } else { TEXT }),
                ),
            ])
        })
        .collect();
    frame.render_widget(
        Paragraph::new(disp_items).block(panel_block("Displays")),
        chunks[0],
    );

    let cur_mode = state.snapshot.active_mode.as_deref().unwrap_or("split");
    let mcols = Layout::default()
        .direction(Direction::Horizontal)
        .constraints([
            Constraint::Percentage(33),
            Constraint::Percentage(34),
            Constraint::Percentage(33),
        ])
        .split(chunks[1]);
    render_mode_chip(frame, mcols[0], cur_mode == "mac", "1", "Primary");
    render_mode_chip(frame, mcols[1], cur_mode == "split", "2", "Split PBP");
    render_mode_chip(frame, mcols[2], cur_mode == "windows", "3", "Peer");

    let bri = state
        .snapshot
        .ddc
        .values
        .get("0x10")
        .map(|v| (v.current, v.max.max(100)));
    let con = state
        .snapshot
        .ddc
        .values
        .get("0x12")
        .map(|v| (v.current, v.max.max(100)));
    let w = chunks[2].width.saturating_sub(4).max(16) as usize;
    let mut lines = Vec::new();
    lines.extend(render_slider_rows("Brightness (0x10)", bri, AMBER, w, false));
    lines.extend(render_slider_rows("Contrast (0x12)", con, TEXT, w, false));
    frame.render_widget(
        Paragraph::new(lines).block(panel_block("Picture")),
        chunks[2],
    );

    let input_str = state
        .snapshot
        .ddc
        .values
        .get("0x60")
        .map(|v| format_input_value(v.current))
        .unwrap_or_else(|| "-".into());
    let peer_url = state
        .snapshot
        .peer_health
        .url
        .as_deref()
        .unwrap_or("Not paired");
    frame.render_widget(
        Paragraph::new(vec![
            Line::from(vec![
                Span::styled("  Input: ", Style::default().fg(MUTED)),
                Span::styled(input_str, Style::default().fg(SKY)),
            ]),
            Line::from(vec![
                Span::styled("  Peer:  ", Style::default().fg(MUTED)),
                Span::styled(peer_url, Style::default().fg(TEXT)),
            ]),
        ])
        .block(panel_block("Telemetry")),
        chunks[3],
    );
}
