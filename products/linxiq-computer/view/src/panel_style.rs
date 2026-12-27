//! Device and settings surfaces, shared by light and dark appearance.
use egui::{
    pos2, vec2, Align2, Button, Color32, FontId, Rect, Response, RichText, Role, Sense, Stroke,
    StrokeKind, Ui, WidgetInfo,
};

#[derive(Clone, Copy)]
pub struct Palette {
    pub canvas: Color32,
    pub sidebar: Color32,
    pub ink: Color32,
    pub muted: Color32,
    pub line: Color32,
    pub hover: Color32,
    pub control: Color32,
    pub selected: Color32,
    pub accent: Color32,
    pub on_accent: Color32,
    pub success: Color32,
    pub warning: Color32,
}

impl Palette {
    pub fn new(dark: bool) -> Self {
        let rgb = Color32::from_rgb;
        if dark {
            Self {
                canvas: rgb(25, 29, 36),
                sidebar: rgb(20, 24, 31),
                ink: rgb(241, 244, 249),
                muted: rgb(168, 179, 196),
                line: rgb(57, 66, 81),
                hover: rgb(43, 51, 65),
                control: rgb(49, 60, 77),
                selected: rgb(39, 60, 96),
                accent: rgb(142, 181, 255),
                on_accent: rgb(20, 30, 46),
                success: rgb(125, 218, 170),
                warning: rgb(250, 198, 111),
            }
        } else {
            Self {
                canvas: rgb(253, 254, 255),
                sidebar: rgb(245, 247, 251),
                ink: rgb(25, 33, 47),
                muted: rgb(84, 97, 116),
                line: rgb(226, 232, 241),
                hover: rgb(241, 245, 251),
                control: rgb(233, 238, 246),
                selected: rgb(228, 237, 255),
                accent: rgb(36, 83, 206),
                on_accent: Color32::WHITE,
                success: rgb(19, 116, 70),
                warning: rgb(152, 88, 13),
            }
        }
    }

    pub fn get(ui: &Ui) -> Self {
        Self::new(ui.visuals().dark_mode)
    }
}

pub fn configure(ctx: &egui::Context) {
    ctx.all_styles_mut(|style| {
        let colors = Palette::new(style.visuals.dark_mode);
        style.visuals.panel_fill = colors.canvas;
        style.visuals.weak_text_color = Some(colors.muted);
        style.visuals.widgets.noninteractive.fg_stroke.color = colors.ink;
        style.visuals.widgets.noninteractive.bg_stroke.color = colors.line;
        style.visuals.selection.bg_fill = colors.selected;
        style.visuals.selection.stroke = Stroke::new(1.0, colors.accent);
        for (widget, fill) in [
            (&mut style.visuals.widgets.inactive, colors.control),
            (&mut style.visuals.widgets.hovered, colors.hover),
            (&mut style.visuals.widgets.active, colors.selected),
            (&mut style.visuals.widgets.open, colors.selected),
        ] {
            widget.weak_bg_fill = fill;
            widget.bg_fill = fill;
            widget.bg_stroke = Stroke::new(1.0, colors.line);
            widget.fg_stroke.color = colors.ink;
            widget.corner_radius = 8.into();
            widget.expansion = 0.0;
        }
        style
            .text_styles
            .insert(egui::TextStyle::Body, FontId::proportional(14.0));
        style
            .text_styles
            .insert(egui::TextStyle::Button, FontId::proportional(13.0));
        style
            .text_styles
            .insert(egui::TextStyle::Small, FontId::proportional(12.0));
        style.spacing.button_padding = vec2(12.0, 5.0);
        style.spacing.item_spacing = vec2(8.0, 7.0);
        style.visuals.text_cursor.blink = false;
    });
}

#[derive(Clone, Copy)]
pub enum Icon {
    Computer,
    Laptop,
    Search,
    Settings,
    Back,
    Person,
    Shield,
    Plugins,
    Browser,
    Info,
    Chevron,
    ChevronDown,
    Connect,
    Eye,
    Trash,
    Close,
    People,
    Ticket,
    // The remote window's toolbar (bar.rs).
    Keyboard,
    Folder,
    Expand,
    Compress,
    More,
    Pointer,
    HandBack,
    Copy,
    Check,
    Assist,
    Agent,
    Terminal,
    Server,
    Plus,
}

pub fn paint_icon(ui: &Ui, icon: Icon, center: egui::Pos2, color: Color32) {
    let painter = ui.painter();
    let stroke = Stroke::new(1.45, color);
    let at = |x, y| center + vec2(x, y);
    let line = |x1, y1, x2, y2| {
        painter.line_segment([at(x1, y1), at(x2, y2)], stroke);
    };
    let rect = |x, y, w, h, round| {
        painter.rect_stroke(
            Rect::from_min_size(at(x, y), vec2(w, h)),
            round,
            stroke,
            StrokeKind::Middle,
        );
    };
    match icon {
        Icon::Plugins => {
            rect(-7.0, -7.0, 5.2, 5.2, 1.2);
            rect(-7.0, 1.8, 5.2, 5.2, 1.2);
            rect(1.8, 1.8, 5.2, 5.2, 1.2);
            line(4.4, -7.5, 4.4, -1.5);
            line(1.4, -4.5, 7.4, -4.5);
        }
        Icon::Computer => {
            rect(-8.0, -6.0, 16.0, 10.5, 2.0);
            line(0.0, 4.5, 0.0, 7.5);
            line(-3.5, 7.5, 3.5, 7.5);
        }
        Icon::Laptop => {
            rect(-7.0, -6.0, 14.0, 10.0, 2.0);
            line(-9.0, 6.5, 9.0, 6.5);
        }
        Icon::Search => {
            painter.circle_stroke(at(-1.3, -1.3), 5.1, stroke);
            line(2.4, 2.4, 6.6, 6.6);
        }
        Icon::Settings => {
            for (y, x) in [(-5.0, -2.6), (0.0, 3.0), (5.0, -0.8)] {
                line(-7.0, y, x - 2.2, y);
                line(x + 2.2, y, 7.0, y);
                painter.circle_stroke(at(x, y), 1.8, stroke);
            }
        }
        Icon::Back => {
            line(6.7, 0.0, -6.7, 0.0);
            line(-6.7, 0.0, -1.6, -5.0);
            line(-6.7, 0.0, -1.6, 5.0);
        }
        Icon::Person => {
            painter.circle_stroke(at(0.0, -4.2), 3.0, stroke);
            painter.line(
                vec![
                    at(-6.6, 6.6),
                    at(-5.5, 3.8),
                    at(-3.0, 2.5),
                    at(3.0, 2.5),
                    at(5.5, 3.8),
                    at(6.6, 6.6),
                    at(-6.6, 6.6),
                ],
                stroke,
            );
        }
        Icon::Shield => {
            painter.line(
                vec![
                    at(0.0, -8.0),
                    at(6.9, -5.0),
                    at(6.6, 1.5),
                    at(3.5, 5.7),
                    at(0.0, 8.0),
                    at(-3.5, 5.7),
                    at(-6.6, 1.5),
                    at(-6.9, -5.0),
                    at(0.0, -8.0),
                ],
                stroke,
            );
            painter.line(vec![at(-2.7, 0.0), at(-0.7, 2.1), at(3.0, -2.0)], stroke);
        }
        Icon::Browser => {
            rect(-8.0, -6.5, 16.0, 13.0, 2.0);
            line(-8.0, -2.5, 8.0, -2.5);
            painter.circle_filled(at(-5.2, -4.5), 0.65, color);
            painter.circle_filled(at(-3.0, -4.5), 0.65, color);
        }
        Icon::Info => {
            painter.circle_stroke(center, 7.3, stroke);
            painter.circle_filled(at(0.0, -3.3), 0.9, color);
            line(0.0, -0.4, 0.0, 4.0);
        }
        Icon::Chevron => {
            line(-2.5, -4.4, 2.1, 0.0);
            line(2.1, 0.0, -2.5, 4.4);
        }
        Icon::ChevronDown => {
            line(-4.4, -2.5, 0.0, 2.1);
            line(0.0, 2.1, 4.4, -2.5);
        }
        Icon::Connect => {
            line(-7.0, -5.8, -7.0, 5.8);
            line(-7.0, -5.8, -2.5, -5.8);
            line(-7.0, 5.8, -2.5, 5.8);
            line(-3.5, 0.0, 7.5, 0.0);
            line(7.5, 0.0, 3.2, -4.1);
            line(7.5, 0.0, 3.2, 4.1);
        }
        Icon::Eye => {
            painter.line(vec![at(-8.0, 0.0), at(-4.2, -3.8), at(0.0, -5.0), at(4.2, -3.8),
                at(8.0, 0.0), at(4.2, 3.8), at(0.0, 5.0), at(-4.2, 3.8), at(-8.0, 0.0)], stroke);
            painter.circle_stroke(center, 2.1, stroke);
        }
        Icon::Trash => {
            line(-7.0, -4.0, 7.0, -4.0);
            line(-2.5, -6.4, 2.5, -6.4);
            painter.line(vec![at(-5.0, -4.0), at(-4.0, 6.5), at(4.0, 6.5), at(5.0, -4.0)], stroke);
            line(-1.7, -1.4, -1.7, 3.7);
            line(1.7, -1.4, 1.7, 3.7);
        }
        Icon::Close => {
            line(-4.0, -4.0, 4.0, 4.0);
            line(-4.0, 4.0, 4.0, -4.0);
        }
        Icon::People => {
            painter.circle_stroke(at(-2.6, -3.6), 2.6, stroke);
            painter.line(vec![at(-8.0, 6.4), at(-7.2, 3.2), at(-5.0, 1.6), at(-0.2, 1.6), at(2.0, 3.2), at(2.8, 6.4), at(-8.0, 6.4)], stroke);
            painter.circle_stroke(at(4.4, -2.6), 2.1, stroke);
            painter.line(vec![at(4.4, 2.0), at(6.6, 2.4), at(7.8, 3.8), at(8.2, 6.4), at(4.8, 6.4)], stroke);
        }
        Icon::Ticket => {
            painter.line(vec![at(-8.0, -5.0), at(8.0, -5.0), at(8.0, -1.8), at(6.2, 0.0), at(8.0, 1.8), at(8.0, 5.0),
                at(-8.0, 5.0), at(-8.0, 1.8), at(-6.2, 0.0), at(-8.0, -1.8), at(-8.0, -5.0)], stroke);
            for y in [-3.0, -0.6, 1.8] {
                line(-1.2, y, -1.2, y + 1.2);
            }
        }
        Icon::Keyboard => {
            rect(-8.0, -5.5, 16.0, 11.0, 2.0);
            for y in [-2.4, 0.4] {
                for x in [-4.8, -1.6, 1.6, 4.8] {
                    painter.circle_filled(at(x, y), 0.8, color);
                }
            }
            line(-3.4, 3.2, 3.4, 3.2);
        }
        Icon::Folder => {
            painter.line(vec![at(-8.0, -5.6), at(-3.2, -5.6), at(-1.6, -3.8), at(8.0, -3.8), at(8.0, 6.0), at(-8.0, 6.0), at(-8.0, -5.6)], stroke);
            line(-8.0, -1.2, 8.0, -1.2);
        }
        Icon::Expand => {
            for (sx, sy) in [(-1.0, -1.0), (1.0, -1.0), (1.0, 1.0), (-1.0, 1.0)] {
                painter.line(vec![at(7.0 * sx, 2.6 * sy), at(7.0 * sx, 7.0 * sy), at(2.6 * sx, 7.0 * sy)], stroke);
            }
        }
        Icon::Compress => {
            for (sx, sy) in [(-1.0, -1.0), (1.0, -1.0), (1.0, 1.0), (-1.0, 1.0)] {
                painter.line(vec![at(7.0 * sx, 2.8 * sy), at(2.8 * sx, 2.8 * sy), at(2.8 * sx, 7.0 * sy)], stroke);
            }
        }
        Icon::More => {
            for x in [-5.0, 0.0, 5.0] {
                painter.circle_filled(at(x, 0.0), 1.5, color);
            }
        }
        Icon::Pointer => {
            painter.line(vec![at(-4.5, -7.5), at(-4.5, 5.0), at(-1.4, 2.2), at(0.9, 7.2), at(3.0, 6.3), at(0.8, 1.4), at(4.8, 1.4), at(-4.5, -7.5)], stroke);
        }
        Icon::Assist => {
            // A lifebuoy: help, someone helping.
            painter.circle_stroke(center, 7.2, stroke);
            painter.circle_stroke(center, 3.0, stroke);
            for (sx, sy) in [(1.0, 1.0), (-1.0, 1.0), (1.0, -1.0), (-1.0, -1.0)] {
                line(2.1 * sx, 2.1 * sy, 5.1 * sx, 5.1 * sy);
            }
        }
        Icon::Agent => {
            // A spark and a small one: an AI at work.
            let star = |cx: f32, cy: f32, r: f32, w: f32| vec![at(cx, cy - r), at(cx + w, cy - w), at(cx + r, cy), at(cx + w, cy + w),
                at(cx, cy + r), at(cx - w, cy + w), at(cx - r, cy), at(cx - w, cy - w), at(cx, cy - r)];
            painter.line(star(-1.6, 1.4, 6.2, 1.5), stroke);
            painter.line(star(5.0, -5.0, 2.8, 0.7), stroke);
        }
        Icon::Terminal => {
            rect(-7.5, -6.0, 15.0, 12.0, 2.5);
            painter.line(vec![at(-4.2, -2.4), at(-1.6, 0.0), at(-4.2, 2.4)], stroke);
            line(0.6, 2.6, 4.2, 2.6);
        }
        Icon::Plus => {
            line(0.0, -6.0, 0.0, 6.0);
            line(-6.0, 0.0, 6.0, 0.0);
        }
        Icon::Server => {
            rect(-7.0, -6.8, 14.0, 5.8, 1.8);
            rect(-7.0, 1.0, 14.0, 5.8, 1.8);
            line(-4.0, -3.9, -3.2, -3.9);
            line(-4.0, 3.9, -3.2, 3.9);
        }
        Icon::Copy => {
            rect(-4.5, -2.5, 10.5, 10.5, 2.0);
            painter.line(vec![at(-6.5, 3.5), at(-6.5, -6.0), at(3.0, -6.0)], stroke);
        }
        Icon::Check => {
            painter.line(vec![at(-5.5, 0.2), at(-1.8, 3.9), at(5.5, -3.8)], Stroke::new(1.8, color));
        }
        Icon::HandBack => {
            painter.line(vec![at(-6.0, -2.0), at(4.0, -2.0), at(7.0, 1.0), at(4.0, 4.0), at(-1.0, 4.0)], stroke);
            painter.line(vec![at(-2.8, -5.4), at(-6.2, -2.0), at(-2.8, 1.4)], stroke);
        }
    }
}

pub fn icon_button(ui: &mut Ui, icon: Icon, label: &str, selected: bool) -> Response {
    let colors = Palette::get(ui);
    let (rect, response) = ui.allocate_exact_size(vec2(36.0, 36.0), Sense::click());
    response.widget_info(|| WidgetInfo::selected(Role::Button, ui.is_enabled(), selected, label));
    let bg = if selected {
        colors.selected
    } else if response.hovered() {
        colors.hover
    } else {
        colors.canvas
    };
    ui.painter().rect(
        rect,
        8.0,
        bg,
        Stroke::new(
            1.0,
            if response.has_focus() {
                colors.accent
            } else {
                colors.line
            },
        ),
        StrokeKind::Inside,
    );
    paint_icon(
        ui,
        icon,
        rect.center(),
        if selected {
            colors.accent
        } else {
            colors.muted
        },
    );
    response.on_hover_text(label)
}

pub fn nav_button(ui: &mut Ui, icon: Icon, label: &str, selected: bool) -> Response {
    let colors = Palette::get(ui);
    let (rect, response) = ui.allocate_exact_size(vec2(ui.available_width(), 37.0), Sense::click());
    response.widget_info(|| WidgetInfo::selected(Role::Tab, ui.is_enabled(), selected, label));
    let bg = if selected {
        colors.selected
    } else if response.hovered() {
        colors.hover
    } else {
        Color32::TRANSPARENT
    };
    ui.painter().rect(
        rect,
        8.0,
        bg,
        if response.has_focus() {
            Stroke::new(1.0, colors.accent)
        } else {
            Stroke::NONE
        },
        StrokeKind::Inside,
    );
    let color = if selected { colors.accent } else { colors.ink };
    paint_icon(ui, icon, pos2(rect.left() + 17.0, rect.center().y), color);
    ui.painter().text(
        pos2(rect.left() + 32.0, rect.center().y),
        Align2::LEFT_CENTER,
        label,
        FontId::proportional(13.0),
        color,
    );
    response
}

pub fn action(ui: &mut Ui, label: &str, primary: bool, enabled: bool) -> Response {
    let colors = Palette::get(ui);
    let title = RichText::new(label).color(if primary {
        colors.on_accent
    } else {
        colors.muted
    });
    let button = Button::new(title)
        .min_size(vec2(66.0, 32.0))
        .corner_radius(8.0);
    let button = if primary {
        button.fill(colors.accent).stroke(Stroke::NONE)
    } else {
        button.frame(false)
    };
    ui.add_enabled(enabled, button)
}

#[derive(Clone, Copy)]
pub enum ActionTone { Primary, Secondary, Destructive }

pub fn device_action(ui: &mut Ui, icon: Icon, label: &str, tone: ActionTone, enabled: bool) -> Response {
    let colors = Palette::get(ui);
    ui.add_enabled_ui(enabled, |ui| {
        let font = FontId::proportional(13.0);
        let galley = ui.painter().layout_no_wrap(label.to_owned(), font, Color32::PLACEHOLDER);
        let width = (galley.size().x + 42.0).max(72.0);
        let (rect, response) = ui.allocate_exact_size(vec2(width, 33.0), Sense::click());
        response.widget_info(|| WidgetInfo::labeled(Role::Button, ui.is_enabled(), label));
        let (fill, ink, border) = match tone {
            ActionTone::Primary => (colors.accent, colors.on_accent, colors.accent),
            ActionTone::Secondary | ActionTone::Destructive => {
                let color = if matches!(tone, ActionTone::Destructive) { ui.visuals().error_fg_color } else { colors.ink };
                let fill = if response.hovered() { colors.hover } else { colors.canvas };
                (fill, color, colors.line)
            }
        };
        let border = if response.has_focus() { colors.accent } else { border };
        ui.painter().rect(rect, 8.0, fill, Stroke::new(1.0, border), StrokeKind::Inside);
        let center = rect.center().y;
        paint_icon(ui, icon, pos2(rect.left() + 16.0, center), ink);
        ui.painter().galley(pos2(rect.left() + 29.0, center - galley.size().y / 2.0), galley, ink);
        response
    }).inner
}

pub fn dot(ui: &mut Ui, color: Color32) {
    let (rect, _) = ui.allocate_exact_size(vec2(7.0, 10.0), Sense::hover());
    ui.painter().circle_filled(rect.center(), 3.25, color);
}

pub fn toggle(ui: &mut Ui, value: bool, enabled: bool, label: &str) -> Response {
    let colors = Palette::get(ui);
    ui.add_enabled_ui(enabled, |ui| {
        let (target, response) = ui.allocate_exact_size(vec2(44.0, 32.0), Sense::click());
        response
            .widget_info(|| WidgetInfo::selected(Role::CheckBox, ui.is_enabled(), value, label));
        let track = Rect::from_center_size(target.center(), vec2(36.0, 20.0));
        let bg = if value { colors.accent } else { colors.control };
        let border = if response.has_focus() {
            colors.accent
        } else {
            colors.line
        };
        ui.painter().rect(
            track,
            10.0,
            bg,
            Stroke::new(1.0, border),
            StrokeKind::Inside,
        );
        let x = if value {
            track.right() - 10.0
        } else {
            track.left() + 10.0
        };
        ui.painter().circle_filled(
            pos2(x, track.center().y),
            7.0,
            if value {
                colors.on_accent
            } else {
                colors.muted
            },
        );
        response
    })
    .inner
}

/// A text field like the account form's: framed, padded, `width` wide.
pub fn field(ui: &mut Ui, text: &mut String, hint: &str, width: f32, password: bool, enabled: bool) -> Response {
    ui.add_enabled(enabled, egui::TextEdit::singleline(text).hint_text(hint).password(password)
        .desired_width(width).margin(egui::Margin::symmetric(8, 7)))
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Tone { Neutral, Accent, Success, Warning }

/// A small rounded label beside a name: 本机, 管理员, an organization a computer is shared with.
pub fn chip(ui: &mut Ui, text: &str, tone: Tone) -> Response {
    let colors = Palette::get(ui);
    let (fill, ink) = match tone {
        Tone::Neutral => (colors.control, colors.muted),
        Tone::Accent => (colors.selected, colors.accent),
        Tone::Success => (colors.success.gamma_multiply(0.14), colors.success),
        Tone::Warning => (colors.warning.gamma_multiply(0.14), colors.warning),
    };
    let galley = ui.painter().layout_no_wrap(text.to_owned(), FontId::proportional(12.0), ink);
    let (rect, response) = ui.allocate_exact_size(vec2(galley.size().x + 14.0, 21.0), Sense::hover());
    ui.painter().rect_filled(rect, 10.5, fill);
    ui.painter().galley(pos2(rect.left() + 7.0, rect.center().y - galley.size().y / 2.0), galley, ink);
    response
}

/// Copies `text` when clicked; for a moment after, shows a check mark and 已复制 (`label` otherwise, beside a copy icon).
/// `size` is the label's text size.
pub fn copy_action(ui: &mut Ui, label: &str, text: &str, size: f32, ink: Color32) -> Response {
    let colors = Palette::get(ui);
    let id = ui.next_auto_id().with("copied");
    let now = ui.input(|input| input.time);
    let copied = ui.data(|data| data.get_temp::<f64>(id)).is_some_and(|at| now - at < 1.6);
    if copied { ui.ctx().request_repaint_after(std::time::Duration::from_millis(200)); }
    let (shown, color) = if copied { ("已复制", colors.success) } else { (label, ink) };
    let galley = ui.painter().layout_no_wrap(shown.to_owned(), FontId::proportional(size), color);
    // The text starts where the control does (in line with what is above it); the hover background reaches out.
    let (rect, response) = ui.allocate_exact_size(vec2(galley.size().x + 30.0, (galley.size().y + 10.0).max(28.0)), Sense::click());
    response.widget_info(|| WidgetInfo::labeled(Role::Button, true, label));
    if response.hovered() || response.has_focus() {
        ui.painter().rect(rect.expand2(vec2(6.0, 0.0)), 7.0, colors.hover, if response.has_focus() { Stroke::new(1.0, colors.accent) } else { Stroke::NONE }, StrokeKind::Inside);
    }
    ui.painter().galley(pos2(rect.left(), rect.center().y - galley.size().y / 2.0), galley, color);
    paint_icon(ui, if copied { Icon::Check } else { Icon::Copy }, pos2(rect.right() - 15.0, rect.center().y), if copied { colors.success } else { colors.muted });
    if response.clicked() {
        ui.ctx().copy_text(text.to_owned());
        ui.data_mut(|data| data.insert_temp(id, now));
    }
    response.on_hover_text("复制")
}

/// A quiet action inside a row: text that tints on hover (退出登录, 作废, 刷新), red when it removes something.
pub fn link_action(ui: &mut Ui, label: &str, tone: ActionTone, enabled: bool) -> Response {
    let colors = Palette::get(ui);
    ui.add_enabled_ui(enabled, |ui| {
        let ink = match tone {
            ActionTone::Primary => colors.accent,
            ActionTone::Secondary => colors.muted,
            ActionTone::Destructive => ui.visuals().error_fg_color,
        };
        let ink = if ui.is_enabled() { ink } else { ink.gamma_multiply(0.5) };
        let galley = ui.painter().layout_no_wrap(label.to_owned(), FontId::proportional(13.0), ink);
        let (rect, response) = ui.allocate_exact_size(vec2(galley.size().x + 18.0, 28.0), Sense::click());
        response.widget_info(|| WidgetInfo::labeled(Role::Button, ui.is_enabled(), label));
        if response.hovered() || response.has_focus() {
            ui.painter().rect(rect, 7.0, colors.hover, if response.has_focus() { Stroke::new(1.0, colors.accent) } else { Stroke::NONE }, StrokeKind::Inside);
        }
        ui.painter().galley(pos2(rect.left() + 9.0, rect.center().y - galley.size().y / 2.0), galley, ink);
        response
    }).inner
}

/// The heading over a group of rows, as 系统权限 on 本机接入.
pub fn section(ui: &mut Ui, title: &str) {
    ui.add_space(14.0);
    ui.label(RichText::new(title).weak().size(12.0).strong());
    ui.add_space(2.0);
}

/// A card: a rounded frame with a hairline border, `accent` to draw the eye (a prompt, a code shown once).
pub fn card<R>(ui: &mut Ui, accent: bool, add: impl FnOnce(&mut Ui) -> R) -> R {
    let colors = Palette::get(ui);
    egui::Frame::new()
        .fill(if accent { colors.selected.gamma_multiply(0.45) } else { colors.canvas })
        .stroke(Stroke::new(1.0, if accent { colors.accent.gamma_multiply(0.55) } else { colors.line }))
        .corner_radius(10.0)
        .inner_margin(egui::Margin::symmetric(14, 12))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            add(ui)
        })
        .inner
}

/// The 34×34 icon tile of a device row.
pub fn tile(ui: &mut Ui, icon: Icon, highlighted: bool) {
    let colors = Palette::get(ui);
    let (rect, _) = ui.allocate_exact_size(vec2(34.0, 34.0), Sense::hover());
    ui.painter().rect_filled(rect, 8.0, if highlighted { colors.selected } else { colors.control });
    paint_icon(ui, icon, rect.center(), if highlighted { colors.accent } else { colors.muted });
}

/// 在线 in green, or 离线 and when, after a status dot.
pub fn presence(ui: &mut Ui, online: bool, offline_text: &str) {
    let colors = Palette::get(ui);
    let color = if online { colors.success } else { colors.muted };
    dot(ui, color);
    // Shortened when the line runs out, before the actions at its end.
    ui.add(egui::Label::new(RichText::new(if online { "在线" } else { offline_text }).color(color).size(12.0)).truncate());
}

/// A row of `height`, its contents centered on one line (a trailing right-to-left part stays on that line too).
pub(crate) fn line<R>(ui: &mut Ui, height: f32, add: impl FnOnce(&mut Ui) -> R) -> R {
    ui.allocate_ui_with_layout(vec2(ui.available_width(), height), egui::Layout::left_to_right(egui::Align::Center), |ui| {
        ui.set_min_height(height);
        add(ui)
    }).inner
}

pub(crate) fn text<'a>(value: &'a serde_json::Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or("")
}

pub(crate) fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as u64)
}

pub(crate) fn rights(permissions: &serde_json::Value) -> String {
    if permissions["mode"] != "control" {
        return "仅查看".into();
    }
    let extra: Vec<&str> = [("files", "文件"), ("commands", "终端"), ("agents", "Agent")]
        .into_iter()
        .filter(|(key, _)| permissions[*key] == true)
        .map(|(_, label)| label)
        .collect();
    if extra.is_empty() { "可控制".into() } else { format!("可控制 · {}", extra.join("、")) }
}

/// Who connects: their device name, and what they are (AI, a guest, an invited account).
pub(crate) fn who(controller: &serde_json::Value) -> String {
    let name = controller["name"].as_str().unwrap_or("对方");
    let kind = if controller["kind"] == "agent" {
        "AI".to_owned()
    } else if let Some(account) = controller["account"].as_str() {
        account.to_owned()
    } else if controller["guest"] == true {
        "未登录".to_owned()
    } else {
        "灵栖用户".to_owned()
    };
    format!("{name}（{kind}）")
}

/// When an assistance ends at the latest (“1 小时 20 分钟后结束”).
pub(crate) fn ends(at: Option<u64>) -> String {
    let Some(at) = at else { return String::new() };
    let minutes = at.saturating_sub(now_ms()) / 60_000;
    match minutes {
        0 => "即将结束".into(),
        1..=59 => format!("{minutes} 分钟后结束"),
        _ if minutes % 60 == 0 => format!("{} 小时后结束", minutes / 60),
        _ => format!("{} 小时 {} 分钟后结束", minutes / 60, minutes % 60),
    }
}

