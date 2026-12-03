use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::Paragraph;
use ratatui::Frame;

use crate::tui::app::{AppState, PictureSlider};
use crate::tui::widgets::{horizontal_rule, panel_block, render_mode_chip, render_slider_rows};
use crate::ui::table::truncate_visible;
use crate::ui::theme::{format_input_value, TuiTheme};

pub fn render_control_rack_pane(frame: &mut Frame, area: Rect, state: &mut AppState) {
    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(10),
            Constraint::Length(1),
            Constraint::Min(4),
            Constraint::Length(1),
            Constraint::Length(4),
        ])
        .split(area);

    render_picture_sliders(frame, chunks[0], state);
    horizontal_rule(frame, chunks[1], &state.theme);
    render_displays_list(frame, chunks[2], state);
    horizontal_rule(frame, chunks[3], &state.theme);
    render_hardware_telemetry(frame, chunks[4], state);
}

fn picture_header_line(width: u16, theme: &TuiTheme) -> Line<'static> {
    let mut spans = vec![Span::styled(
        truncate_visible("Picture & Sound", width as usize),
        Style::default().fg(theme.text).add_modifier(Modifier::BOLD),
    )];
    if width >= 46 {
        spans.push(Span::styled(
            "  [Space] Select  [←/→] ±5%",
            Style::default().fg(theme.dim),
        ));
    } else if width >= 32 {
        spans.push(Span::styled(
            "  [Space] [←/→]",
            Style::default().fg(theme.dim),
        ));
    }
    Line::from(spans)
}

fn render_picture_sliders(frame: &mut Frame, area: Rect, state: &mut AppState) {
    let theme = state.theme;
    let ddc_ok = state.selected_ddc_supported();
    let bri = state.current_brightness();
    let bri_reading = bri.map(|(v, m, _)| (v, m));
    let bri_tag = match bri {
        Some((_, _, true)) => Some("SW"),
        Some((_, _, false)) => Some("DDC"),
        None if !ddc_ok => Some("SW"),
        None => None,
    };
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

    let slider_w = area.width.saturating_sub(2) as usize;
    let mut lines = vec![picture_header_line(area.width, &theme)];
    lines.extend(render_slider_rows(
        "Brightness",
        bri_reading,
        state.active_slider == PictureSlider::Brightness,
        bri_tag,
        theme.amber,
        slider_w,
        area.height >= 10,
        &theme,
    ));
    lines.extend(render_slider_rows(
        "Contrast (0x12)",
        con,
        state.active_slider == PictureSlider::Contrast,
        if ddc_ok { None } else { Some("DDC") },
        theme.text,
        slider_w,
        false,
        &theme,
    ));
    lines.extend(render_slider_rows(
        "Speaker (0x62)",
        vol,
        state.active_slider == PictureSlider::Speaker,
        if ddc_ok { None } else { Some("DDC") },
        theme.text,
        slider_w,
        false,
        &theme,
    ));
    frame.render_widget(Paragraph::new(lines), area);

    // Record clickable hit boxes for each slider band
    let bri_h = if area.height >= 10 { 3 } else { 2 };
    let y0 = area.y.saturating_add(1);
    state.hit_map.slider_rects.push((PictureSlider::Brightness, Rect::new(area.x, y0, area.width, bri_h)));
    state.hit_map.slider_rects.push((PictureSlider::Contrast, Rect::new(area.x, y0 + bri_h, area.width, 2)));
    state.hit_map.slider_rects.push((PictureSlider::Speaker, Rect::new(area.x, y0 + bri_h + 2, area.width, 2)));
}

fn render_displays_list(frame: &mut Frame, area: Rect, state: &mut AppState) {
    let theme = &state.theme;
    let mut disp_lines = vec![Line::from(vec![
        Span::styled("Displays", Style::default().fg(theme.text).add_modifier(Modifier::BOLD)),
        Span::styled("  [j/k] Select", Style::default().fg(theme.dim)),
    ])];
    if state.snapshot.displays.is_empty() {
        disp_lines.push(Line::from(Span::styled(
            if state.loading { "  Scanning…" } else { "  No displays found" },
            Style::default().fg(theme.muted),
        )));
    } else {
        for (i, d) in state.snapshot.displays.iter().enumerate() {
            let selected = i == state.selected_display;
            let res = match (d.pixel_width, d.pixel_height) {
                (Some(w), Some(h)) => format!("{w}×{h}"),
                _ => String::new(),
            };
            let ddc_tag = if d.ddc_supported || (selected && state.selected_ddc_supported()) {
                "DDC"
            } else {
                "SW"
            };
            let name_w = area.width.saturating_sub(20).max(8) as usize;
            let name = truncate_visible(&d.name, name_w);
            disp_lines.push(Line::from(vec![
                Span::styled(
                    if selected { "▸ " } else { "  " },
                    Style::default().fg(if selected { theme.amber } else { theme.dim }),
                ),
                Span::styled(
                    name,
                    if selected {
                        Style::default().fg(theme.amber).add_modifier(Modifier::BOLD)
                    } else {
                        Style::default().fg(theme.text)
                    },
                ),
                Span::styled(format!(" {res} [{ddc_tag}]"), Style::default().fg(theme.muted)),
            ]));
        }
    }
    state.hit_map.display_list_rect = Some(area);
    frame.render_widget(Paragraph::new(disp_lines), area);
}

fn render_hardware_telemetry(frame: &mut Frame, area: Rect, state: &AppState) {
    let theme = &state.theme;
    let disp = state.selected_display_info();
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
        .unwrap_or_else(|| "-".to_string());
    let prof_str = state
        .snapshot
        .matched_profile
        .as_ref()
        .and_then(|m| m.profile.as_ref())
        .map(|p| p.display_name.clone())
        .unwrap_or_else(|| {
            disp.map(|d| d.transport.clone())
                .unwrap_or_else(|| "none".to_string())
        });

    let lines = vec![
        Line::from(Span::styled("Hardware Telemetry", Style::default().fg(theme.text).add_modifier(Modifier::BOLD))),
        Line::from(vec![
            Span::styled("Input: ", Style::default().fg(theme.muted)),
            Span::styled(input_str, Style::default().fg(theme.sky).add_modifier(Modifier::BOLD)),
            Span::styled("   EDID: ", Style::default().fg(theme.muted)),
            Span::styled(format!("{pnp} {mod_hex}"), Style::default().fg(theme.text)),
        ]),
        Line::from(vec![
            Span::styled("Transport: ", Style::default().fg(theme.muted)),
            Span::styled(truncate_visible(&prof_str, area.width.saturating_sub(22) as usize), Style::default().fg(theme.text)),
            Span::styled(" · VCP Guard ON", Style::default().fg(theme.emerald)),
        ]),
    ];
    frame.render_widget(Paragraph::new(lines), area);
}

pub fn render_compact_overview(frame: &mut Frame, area: Rect, state: &mut AppState) {
    let theme = state.theme;
    let compact_mode = area.height < 18;
    let constraints = if compact_mode {
        vec![Constraint::Length(4), Constraint::Length(5), Constraint::Min(3)]
    } else {
        vec![
            Constraint::Length(4),
            Constraint::Length(3),
            Constraint::Length(6),
            Constraint::Min(3),
        ]
    };
    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints(constraints)
        .split(area);

    // Displays list
    let disp_items: Vec<Line> = if state.snapshot.displays.is_empty() {
        vec![Line::from(Span::styled(
            if state.loading { "  Probing displays…" } else { "  No displays detected ([r] retry)" },
            Style::default().fg(theme.muted),
        ))]
    } else {
        state
            .snapshot
            .displays
            .iter()
            .enumerate()
            .map(|(i, d)| {
                let selected = i == state.selected_display;
                let tag = if d.ddc_supported || (selected && state.selected_ddc_supported()) {
                    "DDC"
                } else {
                    "SW"
                };
                let res = match (d.pixel_width, d.pixel_height) {
                    (Some(w), Some(h)) => format!(" {w}×{h}"),
                    _ => String::new(),
                };
                Line::from(vec![
                    Span::styled(if selected { "▸ " } else { "  " }, Style::default().fg(if selected { theme.amber } else { theme.dim })),
                    Span::styled(
                        d.name.as_str(),
                        Style::default().fg(if selected { theme.amber } else { theme.text }),
                    ),
                    Span::styled(format!("{res} [{tag}]"), Style::default().fg(theme.muted)),
                ])
            })
            .collect()
    };
    let disp_block = panel_block("Displays ([j/k])", &theme);
    let disp_inner = disp_block.inner(chunks[0]);
    state.hit_map.display_list_rect = Some(Rect::new(disp_inner.x, disp_inner.y.saturating_sub(1), disp_inner.width, disp_inner.height + 1));
    frame.render_widget(Paragraph::new(disp_items).block(disp_block), chunks[0]);

    let (pic_idx, tel_idx) = if compact_mode {
        (1, 2)
    } else {
        let cur_mode = state.snapshot.active_mode.as_deref();
        let enabled = state.mode_controls_enabled();
        let mcols = Layout::default()
            .direction(Direction::Horizontal)
            .constraints([Constraint::Percentage(33), Constraint::Percentage(34), Constraint::Percentage(33)])
            .split(chunks[1]);
        for (id, key, lbl, r) in [
            ("mac", "1", "Primary", mcols[0]),
            ("split", "2", "Split", mcols[1]),
            ("windows", "3", "Peer", mcols[2]),
        ] {
            render_mode_chip(frame, r, cur_mode == Some(id), enabled, key, lbl, &theme);
            state.hit_map.mode_chip_rects.push((id, r));
        }
        (2, 3)
    };

    let bri = state.current_brightness();
    let bri_tag = bri.map(|(_, _, sw)| if sw { "SW" } else { "DDC" });
    let con = state.snapshot.ddc.values.get("0x12").map(|v| (v.current, v.max.max(100)));
    let w = chunks[pic_idx].width.saturating_sub(4) as usize;
    let mut lines = render_slider_rows(
        "Brightness",
        bri.map(|(v, m, _)| (v, m)),
        state.active_slider == PictureSlider::Brightness,
        bri_tag,
        theme.amber,
        w,
        false,
        &theme,
    );
    let pic_blk = panel_block("Picture ([←/→] ±5%)", &theme);
    let pic_inner = pic_blk.inner(chunks[pic_idx]);
    state.hit_map.slider_rects.push((
        PictureSlider::Brightness,
        Rect::new(pic_inner.x, pic_inner.y, pic_inner.width, 2.min(pic_inner.height)),
    ));
    if chunks[pic_idx].height >= 6 && pic_inner.height >= 4 {
        state.hit_map.slider_rects.push((
            PictureSlider::Contrast,
            Rect::new(pic_inner.x, pic_inner.y.saturating_add(2), pic_inner.width, 2),
        ));
        lines.extend(render_slider_rows(
            "Contrast (0x12)",
            con,
            state.active_slider == PictureSlider::Contrast,
            None,
            theme.text,
            w,
            false,
            &theme,
        ));
    }
    frame.render_widget(Paragraph::new(lines).block(pic_blk), chunks[pic_idx]);

    let input_str = state
        .snapshot
        .ddc
        .values
        .get("0x60")
        .map(|v| format_input_value(v.current))
        .unwrap_or_else(|| "-".to_string());
    let mode_lbl = state.snapshot.active_mode.as_deref().unwrap_or("direct");
    frame.render_widget(
        Paragraph::new(vec![Line::from(vec![
            Span::styled(" Input: ", Style::default().fg(theme.muted)),
            Span::styled(input_str, Style::default().fg(theme.sky)),
            Span::styled("   Mode: ", Style::default().fg(theme.muted)),
            Span::styled(mode_lbl, Style::default().fg(theme.text)),
        ])])
        .block(panel_block("Status", &theme)),
        chunks[tel_idx],
    );
}
