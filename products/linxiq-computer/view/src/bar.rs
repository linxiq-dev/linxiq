//! The viewer's toolbar: a small capsule floating at the top centre of the picture, in a window and in full screen
//! alike. It comes out when the pointer reaches the top edge there (or its handle), while one of its menus is open or
//! the window needs the person (connecting, an error, the AI asking for help, a confirmation), and folds back into a
//! thin handle a moment after the pointer leaves. Pinned (更多 menu), it stays out; in a window the picture then starts
//! below it. Under it: short notes. Its panels (连接详情, 文件传输, 快捷键) and confirmations are here too.
use crate::panel_style::{paint_icon, Icon};
use crate::prefs::Scale;
use crate::{emit, human, local, Screen, WindowOp};
use egui::{
    pos2, vec2, Align2, Button, Color32, CornerRadius, Frame, Id, Label, Margin, Order, Rect, RectAlign, Response,
    RichText, Sense, Shadow, Shape, Stroke, StrokeKind, Ui, Role, WidgetInfo,
};
use serde_json::json;
use std::time::{Duration, Instant};

/// The capsule's height and its gap to the top edge.
const BAR_HEIGHT: f32 = 40.0;
const BAR_TOP: f32 = 8.0;
/// Where the picture starts in a window with the toolbar pinned: below it, never covered.
pub(crate) const PINNED_INSET: f32 = BAR_HEIGHT + 2.0 * BAR_TOP;
/// The top edge over the toolbar's width, this deep, brings it out.
const EDGE_ZONE: f32 = 6.0;
/// How long it stays out after the pointer left it.
const LINGER: Duration = Duration::from_millis(1200);

// Dark glass over any picture, light or dark (the settings window's dark palette, panel_style.rs).
const GLASS: Color32 = Color32::from_rgba_unmultiplied_const(22, 25, 31, 238);
const EDGE: Color32 = Color32::from_rgba_unmultiplied_const(255, 255, 255, 24);
const HOVER: Color32 = Color32::from_rgba_unmultiplied_const(255, 255, 255, 20);
const OPEN: Color32 = Color32::from_rgba_unmultiplied_const(255, 255, 255, 34);
const INK: Color32 = Color32::from_rgb(241, 244, 249);
const MUTED: Color32 = Color32::from_rgb(168, 179, 196);
const ACCENT: Color32 = Color32::from_rgb(142, 181, 255);
const ACCENT_HOVER: Color32 = Color32::from_rgb(168, 199, 255);
const ON_ACCENT: Color32 = Color32::from_rgb(20, 30, 46);
const GREEN: Color32 = Color32::from_rgb(125, 218, 170);
const AMBER: Color32 = Color32::from_rgb(250, 198, 111);
const RED: Color32 = Color32::from_rgb(246, 120, 108);
const RED_SOFT: Color32 = Color32::from_rgba_unmultiplied_const(246, 120, 108, 44);

/// Key combinations for the 键盘 menu, as the remote computer's system names them: what it does, the keys, their codes.
type Combo = (&'static str, &'static str, &'static [&'static str]);
fn combos(platform: &str) -> &'static [Combo] {
    if platform == "darwin" {
        &[("切换应用", "⌘ Tab", &["MetaLeft", "Tab"]), ("聚焦搜索", "⌘ 空格", &["MetaLeft", "Space"]),
          ("强制退出", "⌘ Option Esc", &["MetaLeft", "AltLeft", "Escape"]), ("截屏", "⌘ Shift 3", &["MetaLeft", "ShiftLeft", "Digit3"]),
          ("退出应用", "⌘ Q", &["MetaLeft", "KeyQ"])]
    } else {
        &[("开始菜单", "Win", &["MetaLeft"]), ("切换窗口", "Alt+Tab", &["AltLeft", "Tab"]), ("任务管理器", "Ctrl+Shift+Esc", &["ControlLeft", "ShiftLeft", "Escape"]),
          ("显示桌面", "Win+D", &["MetaLeft", "KeyD"]), ("文件资源管理器", "Win+E", &["MetaLeft", "KeyE"]), ("运行", "Win+R", &["MetaLeft", "KeyR"]),
          ("关闭窗口", "Alt+F4", &["AltLeft", "F4"]), ("截屏", "PrtSc", &["PrintScreen"])]
    }
}

fn power_label(action: &str, platform: &str) -> &'static str {
    match action {
        "lock" => if platform == "darwin" { "锁定（关闭显示器）" } else { "锁定" },
        "logoff" => "注销…", "restart" => "重启…", "shutdown" => "关机…", "sleep" => "睡眠…", _ => "",
    }
}

const SHORTCUTS: &[(&str, &str)] = &[
    ("Ctrl+Alt+H", "接管或交还控制"), ("Ctrl+Alt+← / →", "切换对方的显示器"), ("Ctrl+Alt+End", "发送 Ctrl+Alt+Del（Windows）"),
    ("Ctrl+Alt+Enter", "全屏或退出全屏"), ("Ctrl+Alt+M", "显示工具栏"),
];

/// The window's look: the settings window's dark palette, rounder windows and menus with soft shadows.
pub(crate) fn style(ctx: &egui::Context) {
    crate::panel_style::configure(ctx);
    ctx.all_styles_mut(|style| {
        let visuals = &mut style.visuals;
        visuals.window_fill = Color32::from_rgb(27, 31, 39);
        visuals.window_stroke = Stroke::new(1.0, EDGE);
        visuals.window_corner_radius = CornerRadius::same(12);
        visuals.menu_corner_radius = CornerRadius::same(10);
        visuals.window_shadow = Shadow { offset: [0, 10], blur: 30, spread: 0, color: Color32::from_black_alpha(110) };
        visuals.popup_shadow = Shadow { offset: [0, 8], blur: 22, spread: 0, color: Color32::from_black_alpha(100) };
        style.spacing.menu_margin = Margin::same(6);
        style.spacing.window_margin = Margin::same(14);
    });
}

/// Menus from the toolbar: rows of one height (menu_row), egui's own buttons (a submenu) as roomy.
fn menu_look(style: &mut egui::Style) {
    egui::containers::menu::menu_style(style);
    style.spacing.button_padding = vec2(10.0, 6.0);
    style.spacing.item_spacing = vec2(8.0, 1.0);
}

fn heading(ui: &mut Ui, text: &str) {
    ui.add_space(4.0);
    ui.horizontal(|ui| {
        ui.add_space(12.0);
        ui.add(Label::new(RichText::new(text).size(11.5).color(MUTED)).selectable(false));
    });
    ui.add_space(1.0);
}

/// One row of a toolbar menu: the label, then on the right a quiet hint (the keys, a size) and, for a choice or a
/// switch (`check` is Some), a column with its check mark. Hovered rows are lit; disabled ones are dimmed.
fn menu_row(ui: &mut Ui, label: &str, check: Option<bool>, hint: Option<&str>) -> Response {
    let enabled = ui.is_enabled();
    let ink = if enabled { INK } else { MUTED.gamma_multiply(0.75) };
    let text = ui.painter().layout_no_wrap(label.to_owned(), egui::FontId::proportional(13.5), ink);
    let hint = hint.map(|hint| ui.painter().layout_no_wrap(hint.to_owned(), egui::FontId::proportional(12.5), MUTED.gamma_multiply(if enabled { 1.0 } else { 0.75 })));
    let column = if check.is_some() { 24.0 } else { 0.0 };
    let wanted = 12.0 + text.size().x + hint.as_ref().map_or(0.0, |h| h.size().x + 28.0) + column + 12.0;
    let response = ui.allocate_response(vec2(wanted, 30.0), if enabled { Sense::click() } else { Sense::hover() });
    let checked = check == Some(true);
    response.widget_info(|| WidgetInfo::selected(Role::MenuItem, enabled, checked, label));
    let (rect, painter) = (response.rect, ui.painter());
    if enabled && response.hovered() { painter.rect_filled(rect, 6.0, HOVER); }
    painter.galley(pos2(rect.left() + 12.0, rect.center().y - text.size().y / 2.0), text, ink);
    if let Some(hint) = hint {
        painter.galley(pos2(rect.right() - 12.0 - column - hint.size().x, rect.center().y - hint.size().y / 2.0), hint, MUTED);
    }
    if checked {
        let at = |x: f32, y: f32| pos2(rect.right() - 20.0 + x, rect.center().y + y);
        painter.line(vec![at(-4.0, 0.2), at(-1.3, 3.0), at(4.0, -3.4)], Stroke::new(1.7, if enabled { ACCENT } else { MUTED }));
    }
    response
}

fn weak(text: impl Into<String>) -> RichText { RichText::new(text).color(MUTED) }

fn toast(fill: Color32) -> Frame {
    Frame::new().fill(fill).corner_radius(10).inner_margin(Margin::symmetric(14, 8)).stroke(Stroke::new(1.0, EDGE))
        .shadow(Shadow { offset: [0, 4], blur: 16, spread: 0, color: Color32::from_black_alpha(90) })
}

/// A thin line between the toolbar's groups.
fn divider(ui: &mut Ui) {
    let (rect, _) = ui.allocate_exact_size(vec2(9.0, 20.0), Sense::hover());
    ui.painter().line_segment([rect.center_top(), rect.center_bottom()], Stroke::new(1.0, EDGE));
}

/// A toolbar button's look: an icon, lit while hovered or while its menu or panel is open; `danger` turns red on hover.
fn paint_tool(ui: &Ui, rect: Rect, response: &Response, icon: Icon, on: bool, danger: bool) {
    let hovered = response.hovered() && ui.is_enabled();
    let (fill, ink) = if danger && hovered { (RED_SOFT, RED) }
        else if on { (OPEN, INK) } else if hovered { (HOVER, INK) } else { (Color32::TRANSPARENT, MUTED) };
    ui.painter().rect_filled(rect, 8.0, fill);
    paint_icon(ui, icon, rect.center(), ink);
}

fn tool_rect(ui: &mut Ui, name: &str) -> (Rect, Response) {
    let (rect, response) = ui.allocate_exact_size(vec2(32.0, 32.0), Sense::click());
    let enabled = ui.is_enabled();
    response.widget_info(|| WidgetInfo::labeled(Role::Button, enabled, name));
    (rect, response)
}

/// A toolbar button that does one thing.
fn tool(ui: &mut Ui, icon: Icon, name: &str, on: bool, danger: bool) -> Response {
    let (rect, response) = tool_rect(ui, name);
    paint_tool(ui, rect, &response, icon, on, danger);
    response.on_hover_text(name)
}

/// The toolbar's text button (接管, 交还): filled with the accent colour when it is the thing to do.
fn pill(ui: &mut Ui, icon: Icon, text: &str, primary: bool, enabled: bool) -> Response {
    let ink = if !enabled { MUTED } else if primary { ON_ACCENT } else { INK };
    let galley = ui.painter().layout_no_wrap(text.to_owned(), egui::FontId::proportional(13.0), ink);
    let size = vec2(galley.size().x + 44.0, 30.0);
    let (rect, response) = ui.allocate_exact_size(size, if enabled { Sense::click() } else { Sense::hover() });
    response.widget_info(|| WidgetInfo::labeled(Role::Button, enabled, text));
    let hovered = enabled && response.hovered();
    let fill = match (primary && enabled, hovered) {
        (true, false) => ACCENT, (true, true) => ACCENT_HOVER, (false, false) => HOVER, (false, true) => OPEN,
    };
    ui.painter().rect_filled(rect, 8.0, fill);
    paint_icon(ui, icon, pos2(rect.left() + 18.0, rect.center().y), ink);
    ui.painter().galley(pos2(rect.left() + 32.0, rect.center().y - galley.size().y / 2.0), galley, ink);
    response
}

impl Screen {
    /// Who holds the remote screen, in one sentence.
    fn holder_line(&self) -> String {
        match self.holder.as_str() {
            "me" => "你正在控制这台电脑".into(),
            "agent" => match &self.agent_step { Some(step) => format!("AI 正在操作：{step}"), None => "AI 正在操作这台电脑".into() },
            "person" => format!("{} 正在控制", self.who.as_deref().unwrap_or("其他人")),
            _ => "现在只看不操作".into(),
        }
    }

    pub(crate) fn draw_ui(&mut self, ctx: &egui::Context, full: bool) {
        let now = Instant::now();
        let screen = ctx.content_rect();
        let reach = self.bar_width.max(220.0) / 2.0 + 24.0;
        let at_edge = ctx.pointer_hover_pos().is_some_and(|p| p.y <= EDGE_ZONE && (p.x - screen.center().x).abs() <= reach);
        // What the person has to see or answer keeps it out: no picture yet, connecting or switching, an error, the AI
        // asking for help, a confirmation.
        let needed = self.shown == 0 || !self.phase.is_empty() || self.error.is_some() || self.confirm.is_some() || self.assistance.is_object();
        let want = self.prefs.pinned || needed || at_edge || self.bar_hovered || self.handle_hovered || egui::Popup::is_any_open(ctx);
        if want { self.bar_until = Some(self.bar_until.map_or(now + LINGER, |until| until.max(now + LINGER))) }
        let out = want || self.bar_until.is_some_and(|until| now < until);
        if !want { if let Some(until) = self.bar_until.filter(|until| now < *until) { ctx.request_repaint_after(until - now) } }
        let shown = ctx.animate_bool_with_time(Id::unique("bar-out"), out, 0.18);
        (self.bar_hovered, self.handle_hovered) = (false, false);

        let mut below: f32 = 14.0;
        if shown > 0.0 {
            let y = BAR_TOP - (1.0 - shown) * (BAR_HEIGHT + BAR_TOP + 10.0);
            let bar = egui::Area::new(Id::unique("bar")).order(Order::Foreground).constrain(false)
                .anchor(Align2::CENTER_TOP, [0.0, y]).show(ctx, |ui| {
                    ui.multiply_opacity(shown);
                    self.toolbar(ui, full, screen.width());
                });
            self.bar_hovered = bar.response.contains_pointer();
            self.bar_width = bar.response.rect.width();
            below = below.max(bar.response.rect.bottom() + 10.0);
        }
        if shown < 1.0 && self.shown > 0 {
            let handle = egui::Area::new(Id::unique("bar-handle")).order(Order::Foreground)
                .anchor(Align2::CENTER_TOP, [0.0, 0.0]).show(ctx, |ui| {
                    ui.multiply_opacity(1.0 - shown);
                    let (rect, response) = ui.allocate_exact_size(vec2(84.0, 16.0), Sense::click());
                    response.widget_info(|| WidgetInfo::labeled(Role::Button, true, "工具栏"));
                    let width = if response.hovered() { 52.0 } else { 40.0 };
                    let grip = Rect::from_center_size(pos2(rect.center().x, rect.top() + 6.0), vec2(width, 5.0));
                    ui.painter().rect(grip, 2.5, GLASS, Stroke::new(1.0, Color32::from_white_alpha(90)), StrokeKind::Outside);
                    if response.clicked() { self.bar_until = Some(now + Duration::from_secs(3)) }
                });
            self.handle_hovered = handle.response.contains_pointer();
        }
        self.notes(ctx, below, shown > 0.5);
        if self.assistance.is_object() { self.assistance_card(ctx) }
        if self.verification.visible() {
            egui::Window::new("本人确认").collapsible(false).resizable(false).default_width(340.0)
                .show(ctx, |ui| self.verification.draw(ui));
        }
        self.panels(ctx);
        self.confirmation(ctx);
    }

    /// The capsule: who and how (a dot, the computer's name, a short state), 接管 or 交还, then 画面 · 键盘 · 文件 ·
    /// 全屏 · 更多, and 断开. Narrow windows keep the dot and the state, and move 键盘 and 文件 into 更多.
    fn toolbar(&mut self, ui: &mut Ui, full: bool, width: f32) {
        let narrow = width < 620.0;
        Frame::new().fill(GLASS).stroke(Stroke::new(1.0, EDGE)).corner_radius(12).inner_margin(Margin::symmetric(5, 3))
            .shadow(Shadow { offset: [0, 6], blur: 22, spread: 0, color: Color32::from_black_alpha(110) })
            .show(ui, |ui| {
                ui.set_min_height(BAR_HEIGHT - 8.0);
                ui.horizontal(|ui| {
                    ui.set_min_height(BAR_HEIGHT - 8.0);
                    ui.spacing_mut().item_spacing.x = 2.0;
                    self.status_chip(ui, narrow);
                    if self.can_control && self.phase.is_empty() && self.error.is_none() {
                        ui.add_space(4.0);
                        let take = self.wants_takeover();
                        let (icon, label) = if take { (Icon::Pointer, "接管") } else { (Icon::HandBack, "交还") };
                        let hint = format!("{}。{}（Ctrl+Alt+H）", self.holder_line(), if take { "接管后用这台电脑的鼠标和键盘操作" } else { "交还后只看不操作" });
                        if pill(ui, icon, label, take, self.can_toggle_control()).on_hover_text(hint).clicked() { self.toggle_control() }
                        ui.add_space(2.0);
                    }
                    divider(ui);
                    self.tool_menu(ui, Icon::Computer, "画面：显示器、画质、缩放", RectAlign::BOTTOM_START, |screen, ui| screen.picture_menu(ui));
                    if !narrow && self.can_control {
                        self.tool_menu(ui, Icon::Keyboard, "键盘与组合键", RectAlign::BOTTOM_START, |screen, ui| screen.keyboard_menu(ui));
                    }
                    if !narrow && self.file_exchange {
                        let waiting = self.offer.is_some() || self.transfers.iter().any(|t| t.finished.is_none() && t.error.is_none());
                        let files = tool(ui, Icon::Folder, "文件传输", self.files_open, false);
                        if waiting { ui.painter().circle_filled(files.rect.right_top() + vec2(-8.0, 8.0), 3.0, ACCENT); }
                        if files.clicked() { self.files_open = !self.files_open }
                    }
                    let (icon, name) = if full { (Icon::Compress, "退出全屏（Ctrl+Alt+Enter）") } else { (Icon::Expand, "全屏（Ctrl+Alt+Enter）") };
                    if tool(ui, icon, name, false, false).clicked() { self.window_ops.push(WindowOp::ToggleFullscreen) }
                    self.tool_menu(ui, Icon::More, "更多", RectAlign::BOTTOM_END, move |screen, ui| screen.more_menu(ui, narrow));
                    divider(ui);
                    let close = if self.shown == 0 { "取消连接" } else { "断开连接" };
                    if tool(ui, Icon::Close, close, false, true).clicked() { self.quit = true }
                });
            });
    }

    /// The dot, the computer's name and a short state; a click opens 连接详情, hovering tells who holds the screen and
    /// how the picture comes.
    fn status_chip(&mut self, ui: &mut Ui, narrow: bool) {
        let background = ui.painter().add(Shape::Noop);
        let badge = self.badge();
        let inner = ui.horizontal(|ui| {
            ui.set_min_height(30.0);
            ui.spacing_mut().item_spacing.x = 7.0;
            ui.add_space(6.0);
            let (dot, _) = ui.allocate_exact_size(vec2(10.0, 10.0), Sense::hover());
            let color = self.dot();
            ui.painter().circle_filled(dot.center(), 5.0, color.gamma_multiply(0.25));
            ui.painter().circle_filled(dot.center(), 3.5, color);
            if !narrow || badge.is_none() {
                ui.scope(|ui| {
                    ui.set_max_width(if narrow { 120.0 } else { 200.0 });
                    ui.add(Label::new(RichText::new(&self.title).color(INK).strong().size(13.5)).truncate().selectable(false));
                });
            }
            if let Some((text, color, busy)) = &badge {
                if *busy { ui.add(egui::Spinner::new().size(12.0).color(*color)); }
                ui.scope(|ui| {
                    ui.set_max_width(150.0);
                    ui.add(Label::new(RichText::new(text).color(*color).size(12.5)).truncate().selectable(false));
                });
            }
            ui.add_space(6.0);
        });
        let rect = Rect::from_x_y_ranges(inner.response.rect.x_range(), (inner.response.rect.center().y - 15.0)..=(inner.response.rect.center().y + 15.0));
        let response = ui.interact(rect, Id::unique("bar-status"), Sense::click());
        response.widget_info(|| WidgetInfo::labeled(Role::Button, true, "连接详情"));
        if response.hovered() || self.prefs.stats { ui.painter().set(background, Shape::rect_filled(rect, 8.0, if response.hovered() { HOVER } else { Color32::from_white_alpha(10) })) }
        let line = format!("{:.0} 帧/秒 · {} · {}", self.fps,
            self.stats["rttMs"].as_f64().or(self.stats["pairRttMs"].as_f64()).map(|ms| format!("延迟 {ms:.0} ms")).unwrap_or_else(|| "延迟 —".into()),
            match self.stats["relay"].as_bool() { Some(true) => "经服务器中继", Some(false) => "直连", None => "连接中" });
        let holder = self.holder_line();
        let clicked = response.on_hover_ui(|ui| {
            ui.label(RichText::new(&self.title).strong());
            ui.label(holder);
            if self.shown > 0 { ui.label(weak(line)); }
            ui.label(weak("点一下查看连接详情"));
        }).clicked();
        if clicked { self.prefs.stats = !self.prefs.stats; self.prefs.save() }
    }

    /// A short state beside the name, when there is something to say: (text, colour, busy).
    fn badge(&self) -> Option<(String, Color32, bool)> {
        if self.error.is_some() { return Some(("连接出错".into(), RED, false)) }
        // Hidden (a standby window): no spinner, it would ask for a frame after every frame.
        if !self.phase.is_empty() { return Some((self.phase.clone(), AMBER, !self.hidden)) }
        match self.holder.as_str() {
            "me" if !self.input_ready => Some(("正在启用控制".into(), AMBER, true)),
            "me" => None,
            "agent" => Some(("AI 操作中".into(), AMBER, false)),
            "person" if self.who.as_deref() == Some("本机用户") => Some(("被控端已接管".into(), AMBER, false)),
            "person" => Some(("他人控制中".into(), AMBER, false)),
            _ if !self.can_control => Some(("仅查看".into(), MUTED, false)),
            _ => None,
        }
    }

    /// The state's colour: red on an error, amber while connecting or relayed, green otherwise.
    fn dot(&self) -> Color32 {
        if self.error.is_some() { RED } else if !self.phase.is_empty() || self.stats["relay"] == true { AMBER } else { GREEN }
    }

    /// A toolbar button with a menu under it, lit while the menu is open.
    fn tool_menu(&mut self, ui: &mut Ui, icon: Icon, name: &str, align: RectAlign, add: impl FnOnce(&mut Self, &mut Ui)) {
        let (rect, response) = tool_rect(ui, name);
        let popup = egui::Popup::menu(&response).gap(10.0).align(align).style(menu_look);
        let id = popup.get_id();
        popup.show(|ui| add(self, ui));
        let open = egui::Popup::is_id_open(ui.ctx(), id);
        paint_tool(ui, rect, &response, icon, open, false);
        if !open { response.on_hover_text(name); }
    }

    /// 画面: the remote display shown, the quality preset, the scaling.
    fn picture_menu(&mut self, ui: &mut Ui) {
        ui.set_min_width(240.0);
        if self.displays.len() > 1 {
            heading(ui, "显示器");
            for (index, display) in self.displays.clone().iter().enumerate() {
                let id = display["id"].as_str().unwrap_or("");
                let name = format!("显示器 {}{}", index + 1, if display["primary"] == true { "（主）" } else { "" });
                let size = format!("{}×{}", display["width"], display["height"]);
                if menu_row(ui, &name, Some(self.display.as_deref() == Some(id)), Some(&size)).on_hover_text("Ctrl+Alt+← / → 切换").clicked() { self.set_display(id); ui.close() }
            }
            ui.separator();
        }
        heading(ui, "画质");
        for (quality, text, hint) in [("smooth", "流畅", "30 帧，省流量"), ("balanced", "平衡", "适合文字办公"), ("sharp", "清晰", "60 帧，最高 4K")] {
            if menu_row(ui, text, Some(self.quality == quality), Some(hint)).clicked() { self.set_quality(quality); ui.close() }
        }
        ui.separator();
        heading(ui, "缩放");
        for (scale, text) in [(Scale::Fit, "适应窗口"), (Scale::Original, "1:1 像素"), (Scale::Stretch, "铺满窗口")] {
            if menu_row(ui, text, Some(self.prefs.scale == scale), None).clicked() { self.prefs.scale = scale; self.prefs.save(); ui.close() }
        }
    }

    fn keyboard_menu(&mut self, ui: &mut Ui) {
        ui.set_min_width(250.0);
        let mut options = false;
        if cfg!(windows) {
            options = true;
            if menu_row(ui, "发送系统快捷键", Some(self.prefs.system_keys), Some("Win、Alt+Tab…")).on_hover_text("打开时这些键发给对方电脑，不在本机生效").clicked() {
                self.prefs.system_keys = !self.prefs.system_keys;
                self.prefs.save();
                self.sync_capture();
            }
        }
        if cfg!(target_os = "macos") && self.remote_platform != "darwin" && !self.remote_platform.is_empty() {
            options = true;
            if menu_row(ui, "把 ⌘ 当作 Ctrl", Some(self.cmd_as_ctrl), None).on_hover_text("⌘C、⌘V 在对方电脑上就是 Ctrl+C、Ctrl+V").clicked() { self.cmd_as_ctrl = !self.cmd_as_ctrl }
        }
        if options { ui.separator(); }
        heading(ui, if self.control { "发送组合键" } else { "发送组合键（接管后可用）" });
        let control = self.control;
        let windows = self.remote_platform == "win32";
        ui.add_enabled_ui(control, |ui| {
            if windows && menu_row(ui, "安全选项", None, Some("Ctrl+Alt+Del")).on_hover_text("本机按 Ctrl+Alt+End 也可以").clicked() { self.send(json!({ "t": "sas" })); ui.close() }
            for (what, keys, codes) in combos(&self.remote_platform) {
                if menu_row(ui, what, None, Some(keys)).clicked() { self.combo(codes); ui.close() }
            }
        });
    }

    fn more_menu(&mut self, ui: &mut Ui, narrow: bool) {
        ui.set_min_width(240.0);
        // Give back an existing ordinary hold without accepting a request that arrived later.
        if self.control && self.assistance["phase"] == "pending" && menu_row(ui, "交还给 AI", None, None).clicked() {
            self.release_all();
            emit(json!({"type":"control","take":false,"assistance":null}));
            ui.close();
        }
        if narrow {
            if self.can_control { ui.menu_button("键盘", |ui| self.keyboard_menu(ui)); }
            if self.file_exchange && menu_row(ui, "文件传输…", None, None).clicked() { self.files_open = true; ui.close() }
        }
        if self.file_exchange && menu_row(ui, "同步剪贴板", Some(self.prefs.clipboard), None).on_hover_text("在两台电脑之间复制粘贴文字和图片").clicked() {
            self.prefs.clipboard = !self.prefs.clipboard;
            self.prefs.save();
        }
        let sound = self.receiver.as_ref().is_some_and(|r| r.has_audio());
        let row = ui.add_enabled_ui(sound, |ui| menu_row(ui, "播放对方电脑的声音", Some(sound && !self.prefs.muted), (!sound).then_some("没有声音"))).inner;
        if row.clicked() {
            self.prefs.muted = !self.prefs.muted;
            self.prefs.save();
            if let Some(receiver) = &self.receiver { receiver.set_muted(self.prefs.muted) }
        }
        if menu_row(ui, "截图保存到桌面", None, None).clicked() { self.want_screenshot = true; ui.close() }
        if !self.power.is_empty() {
            ui.separator();
            heading(ui, if self.control { "对方电脑" } else { "对方电脑（接管后可用）" });
            let (power, platform, control) = (self.power.clone(), self.remote_platform.clone(), self.control);
            ui.add_enabled_ui(control, |ui| {
                for action in &power {
                    let label = power_label(action, &platform);
                    if label.is_empty() { continue }
                    if menu_row(ui, label, None, None).clicked() {
                        match action.as_str() {
                            "lock" => emit(json!({ "type": "power", "action": "lock" })),
                            "logoff" => self.confirm = Some("logoff"), "restart" => self.confirm = Some("restart"),
                            "shutdown" => self.confirm = Some("shutdown"), "sleep" => self.confirm = Some("sleep"), _ => {}
                        }
                        ui.close();
                    }
                }
            });
        }
        ui.separator();
        if menu_row(ui, "连接详情", Some(self.prefs.stats), None).clicked() { self.prefs.stats = !self.prefs.stats; self.prefs.save() }
        if menu_row(ui, "快捷键…", None, None).clicked() { self.help_open = true; ui.close() }
        ui.separator();
        if menu_row(ui, "始终显示工具栏", Some(self.prefs.pinned), None).on_hover_text("不自动收起；在窗口里画面移到工具栏下方").clicked() {
            self.prefs.pinned = !self.prefs.pinned;
            self.prefs.save();
        }
        if menu_row(ui, "窗口置顶", Some(self.prefs.on_top), None).clicked() {
            self.prefs.on_top = !self.prefs.on_top;
            self.window_ops.push(WindowOp::OnTop(self.prefs.on_top));
            self.prefs.save();
        }
    }

    /// Notes under the toolbar: an error, the picture coming back, the Agent working, files copied there, results.
    /// `bar_out`: the toolbar shows the phase itself (connecting, switching), so it is not repeated here.
    fn notes(&mut self, ctx: &egui::Context, top: f32, bar_out: bool) {
        let agent = self.holder == "agent";
        let offer = self.offer.clone().filter(|_| self.control);
        let running = self.transfers.iter().rev().find(|t| t.finished.is_none() && t.error.is_none()).map(|t| (t.up, t.name.clone(), t.done, t.total));
        let phase = !self.phase.is_empty() && self.shown > 0 && !bar_out;
        if self.error.is_none() && !phase && !agent && offer.is_none() && running.is_none() && self.notices.is_empty() { return }
        egui::Area::new(Id::unique("notes")).order(Order::Foreground).anchor(Align2::CENTER_TOP, [0.0, top]).show(ctx, |ui| {
            ui.vertical_centered(|ui| {
                ui.spacing_mut().item_spacing.y = 8.0;
                if let Some(error) = &self.error { toast(Color32::from_rgba_unmultiplied(92, 36, 34, 242)).show(ui, |ui| ui.label(RichText::new(error).color(INK))); }
                if phase { toast(GLASS).show(ui, |ui| ui.horizontal(|ui| { ui.add(egui::Spinner::new().size(13.0).color(AMBER)); ui.label(RichText::new(&self.phase).color(INK)) })); }
                if agent {
                    toast(Color32::from_rgba_unmultiplied(78, 58, 20, 238)).show(ui, |ui| ui.label(RichText::new(self.holder_line()).color(INK)));
                }
                if let Some((id, label)) = offer {
                    toast(GLASS).show(ui, |ui| ui.horizontal(|ui| {
                        ui.label(RichText::new(format!("对方复制了 {label}")).color(INK));
                        if ui.button("下载到本机").clicked() { self.offer = None; emit(json!({ "type": "files-get", "offer": id })) }
                        if ui.add(Button::new(weak("✕")).frame(false)).on_hover_text("忽略").clicked() { self.offer = None }
                    }));
                }
                if let Some((up, name, done, total)) = running {
                    toast(GLASS).show(ui, |ui| ui.horizontal(|ui| {
                        ui.label(RichText::new(format!("{} {name}", if up { "↑ 上传" } else { "↓ 下载" })).color(INK));
                        let fraction = if total > 0.0 { (done / total) as f32 } else { 0.0 };
                        ui.add(egui::ProgressBar::new(fraction).desired_width(140.0).corner_radius(4).text(format!("{} / {}", human(done), human(total))));
                    }));
                }
                for notice in &self.notices {
                    let fill = if notice.error { Color32::from_rgba_unmultiplied(92, 36, 34, 242) } else { Color32::from_rgba_unmultiplied(24, 62, 44, 240) };
                    toast(fill).show(ui, |ui| ui.label(RichText::new(&notice.text).color(INK)));
                }
            });
        });
    }

    /// The AI asking a person for help, at the top right until the step is claimed or done.
    fn assistance_card(&mut self, ctx: &egui::Context) {
        let narrow = ctx.content_rect().width() < 340.0;
        let margin = if narrow { 6.0 } else { 16.0 };
        let top = BAR_TOP + BAR_HEIGHT + 12.0;
        egui::Area::new(Id::unique("agent-assistance")).order(Order::Foreground).constrain(false)
            .anchor(Align2::RIGHT_TOP, [-margin, top]).show(ctx, |ui| {
                Frame::new().fill(Color32::from_rgb(30, 33, 40)).stroke(Stroke::new(1.0, AMBER.gamma_multiply(0.7))).corner_radius(12)
                    .shadow(Shadow { offset: [0, 8], blur: 22, spread: 0, color: Color32::from_black_alpha(110) })
                    .inner_margin(Margin::same(16)).show(ui, |ui| {
                    ui.set_max_width((ctx.content_rect().width() - 2.0 * margin - 32.0).clamp(60.0, 320.0));
                    let room = (ctx.content_rect().height() - top - 44.0).max(22.0);
                    egui::ScrollArea::vertical().max_height(room).show(ui, |ui| {
                        let title = if self.assistance["phase"] == "preparing" { "正在发起人工求助" } else if self.assistance["phase"] == "claimed" {
                            if self.control { "你已接管这一步" } else { "被控端已接管这一步" }
                        } else if self.assistance["localBusy"] == true { "等待本机用户交还" } else { "AI 请求协助" };
                        ui.label(RichText::new(title).color(AMBER).strong().size(16.0));
                        ui.add_space(2.0);
                        ui.label(weak(format!("目标设备　{}", self.title)));
                        ui.label(RichText::new(self.assistance["reason"].as_str().unwrap_or("")).color(INK));
                        if self.assistance["claiming"] == true {
                            ui.label(weak("正在准备远程输入…"));
                        } else if self.assistance["phase"] == "pending" && self.assistance["localBusy"] != true {
                            ui.label(weak("点工具栏的「接管」，完成后交还给 AI。"));
                        }
                    });
                });
            });
    }

    fn panels(&mut self, ctx: &egui::Context) {
        if self.prefs.stats {
            let mut open = true;
            egui::Window::new("连接详情").open(&mut open).default_pos([16.0, 64.0]).resizable(false).collapsible(false).show(ctx, |ui| {
                let s = &self.stats;
                let text = |v: &serde_json::Value, unit: &str| v.as_f64().map(|n| format!("{n:.0}{unit}")).unwrap_or_else(|| "—".into());
                let connection = match (s["relay"].as_bool(), s["localType"].as_str(), s["remoteType"].as_str()) {
                    (Some(true), ..) => "中继（经服务器转发）".to_string(),
                    (Some(false), Some(l), Some(r)) => format!("直连（{l} → {r}）"),
                    _ => s["connection"].as_str().unwrap_or("—").to_string(),
                };
                egui::Grid::new("stats").num_columns(2).spacing([18.0, 5.0]).show(ui, |ui| {
                    let mut row = |name: &str, value: String| { ui.label(weak(name)); ui.label(value); ui.end_row(); };
                    row("帧率", format!("{:.0} 帧/秒", self.fps));
                    row("码率", format!("{:.1} Mbps", self.kbps / 1000.0));
                    row("延迟", text(&s["rttMs"].clone().as_f64().or(s["pairRttMs"].as_f64()).map(serde_json::Value::from).unwrap_or_default(), " ms"));
                    row("抖动", text(&s["jitterMs"], " ms"));
                    row("丢包", s["packetsLost"].as_i64().map(|n| n.to_string()).unwrap_or_else(|| "—".into()));
                    row("连接", connection);
                    row("画面", match (s["width"].as_u64(), s["height"].as_u64()) { (Some(w), Some(h)) => format!("{w}×{h}"), _ => "—".into() });
                    row("画质", match self.quality.as_str() { "smooth" => "流畅", "sharp" => "清晰", _ => "平衡" }.into());
                    row("对方编码", self.encoder.clone().map(|e| format!("{e}{}", if self.hardware_encoder { "（硬件）" } else { "" })).unwrap_or_else(|| "—".into()));
                    row("本机解码", s["decoder"].as_str().unwrap_or("—").into());
                    row("声音", if self.receiver.as_ref().is_some_and(|r| r.has_audio()) { format!("{:.0} kbps{}", self.audio_kbps, if self.prefs.muted { "（已静音）" } else { "" }) } else { "无".into() });
                });
            });
            if !open { self.prefs.stats = false; self.prefs.save() }
        }

        if self.files_open {
            let mut open = true;
            egui::Window::new("文件传输").open(&mut open).default_pos([60.0, 80.0]).default_width(380.0).resizable(false).collapsible(false).show(ctx, |ui| {
                if !self.control { ui.label(RichText::new("接管后才能传文件").color(AMBER)); }
                ui.horizontal(|ui| {
                    if ui.add_enabled(self.control, Button::new("选择文件发送…")).on_hover_text("发到对方电脑的桌面").clicked() { self.pick_and_send() }
                    if ui.button("打开下载文件夹").clicked() { if let Some(folder) = local::downloads() { local::open_folder(&folder) } }
                });
                ui.label(weak("也可以把文件或文件夹直接拖进远程窗口，会放到对方桌面。在对方电脑上复制文件后，这里可以下载到本机。"));
                if let Some((id, label)) = self.offer.clone().filter(|_| self.control) {
                    ui.horizontal(|ui| {
                        ui.label(format!("对方复制了 {label}"));
                        if ui.button("下载").clicked() { self.offer = None; emit(json!({ "type": "files-get", "offer": id })) }
                    });
                }
                ui.separator();
                if self.transfers.is_empty() { ui.label(weak("还没有传输")); }
                egui::ScrollArea::vertical().max_height(260.0).show(ui, |ui| {
                    for t in self.transfers.iter().rev() {
                        ui.horizontal(|ui| {
                            ui.label(if t.up { "↑" } else { "↓" });
                            ui.label(&t.name);
                        });
                        if let Some(error) = &t.error { ui.label(RichText::new(format!("失败：{error}")).color(RED).small()); }
                        else if let Some(place) = &t.finished { ui.label(weak(format!("完成 · {} · 已到{place}", human(t.total)))); }
                        else {
                            let fraction = if t.total > 0.0 { (t.done / t.total) as f32 } else { 0.0 };
                            ui.add(egui::ProgressBar::new(fraction).corner_radius(4).text(format!("{} / {}", human(t.done), human(t.total))));
                        }
                        ui.add_space(4.0);
                    }
                });
            });
            if !open { self.files_open = false }
        }

        if self.help_open {
            let mut open = true;
            egui::Window::new("快捷键").open(&mut open).default_pos([60.0, 80.0]).resizable(false).collapsible(false).show(ctx, |ui| {
                egui::Grid::new("keys").num_columns(2).spacing([18.0, 6.0]).show(ui, |ui| {
                    for (keys, what) in SHORTCUTS { ui.strong(*keys); ui.label(*what); ui.end_row(); }
                });
                ui.add_space(6.0);
                ui.label(weak(if cfg!(target_os = "macos") { "Mac 上 Ctrl 是 control 键，Alt 是 option 键。这些组合键只在本机生效，不会发给对方。" } else { "这些组合键只在本机生效，不会发给对方。" }));
            });
            if !open { self.help_open = false }
        }
    }

    /// Asked before signing out, restarting, shutting down or putting the remote computer to sleep.
    fn confirmation(&mut self, ctx: &egui::Context) {
        let Some(action) = self.confirm else { return };
        let name = self.title.clone();
        let service = self.remote_platform == "win32";
        let (title, body, ok) = match action {
            "logoff" => (format!("注销 {name}？"), "对方电脑上没保存的内容可能丢失。注销后会停在登录界面。".to_string(), "注销"),
            "restart" => (format!("重启 {name}？"), format!("对方电脑上的程序会先请求保存。{}", if service { "开机后 linxiq 自动运行，停在登录界面时也能重新连接。" } else { "开机后要等 linxiq 运行起来才能重新连接。" }), "重启"),
            "shutdown" => (format!("关闭 {name}？"), "关机后不能远程开机，要有人在那台电脑前按电源键。".to_string(), "关机"),
            _ => (format!("让 {name} 睡眠？"), "睡眠后不能远程唤醒，要有人在那台电脑前动一下鼠标或键盘。".to_string(), "睡眠"),
        };
        let mut choice = None;
        let modal = egui::Modal::new(Id::unique("confirm")).frame(Frame::popup(&ctx.global_style()).inner_margin(Margin::same(20))).show(ctx, |ui| {
            ui.set_width(340.0);
            ui.label(RichText::new(title).strong().size(16.0).color(INK));
            ui.add_space(6.0);
            ui.label(RichText::new(body).color(MUTED));
            ui.add_space(14.0);
            ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                if ui.add(Button::new(RichText::new(ok).color(Color32::WHITE)).fill(Color32::from_rgb(196, 70, 60)).min_size(vec2(72.0, 30.0))).clicked() { choice = Some(true) }
                if ui.add(Button::new("取消").min_size(vec2(72.0, 30.0))).clicked() { choice = Some(false) }
            });
        });
        if modal.should_close() && choice.is_none() { choice = Some(false) }
        if let Some(yes) = choice {
            if yes { emit(json!({ "type": "power", "action": action })) }
            self.confirm = None;
        }
    }
}

/// `LINXIQ_UI_PREVIEW=<folder> cargo test --release bar_preview -- --ignored` writes the toolbar's states as PNGs, over a
/// light and a dark remote desktop.
#[cfg(test)]
mod ui_preview {
    use super::*;
    use crate::prefs::Prefs;
    use egui_kittest::kittest::Queryable;

    fn screen() -> Screen {
        let mut screen = Screen::blank(None, Prefs::blank(), false);
        screen.title = "MacBook Pro".into();
        screen.remote_platform = "darwin".into();
        screen.phase.clear();
        screen.shown = 120;
        screen.input_ready = true;
        screen.fps = 60.0;
        screen.stats = json!({ "relay": false, "rttMs": 4.0, "localType": "host", "remoteType": "host" });
        screen.power = vec!["lock".into(), "restart".into(), "shutdown".into()];
        screen.displays = vec![json!({ "id": "1", "primary": true, "width": 3024, "height": 1964 }), json!({ "id": "2", "width": 2560, "height": 1440 })];
        screen.display = Some("1".into());
        screen.bar_until = Some(Instant::now() + Duration::from_secs(600));
        screen
    }

    /// A remote desktop under the toolbar: a light one with a window, or a dark one.
    fn backdrop(ui: &Ui, light: bool) {
        let rect = ui.ctx().content_rect();
        let painter = ui.ctx().layer_painter(egui::LayerId::background());
        painter.rect_filled(rect, 0.0, if light { Color32::from_rgb(226, 232, 240) } else { Color32::from_rgb(28, 36, 52) });
        painter.rect_filled(Rect::from_min_size(rect.min, vec2(rect.width(), 24.0)), 0.0, if light { Color32::from_rgb(246, 247, 249) } else { Color32::from_rgb(18, 20, 26) });
        let window = Rect::from_min_size(rect.min + vec2(rect.width() * 0.18, 70.0), vec2(rect.width() * 0.6, rect.height() * 0.6));
        painter.rect_filled(window, 10.0, if light { Color32::WHITE } else { Color32::from_rgb(44, 48, 58) });
        for i in 0..6 {
            let y = window.top() + 40.0 + i as f32 * 26.0;
            painter.rect_filled(Rect::from_min_size(pos2(window.left() + 24.0, y), vec2(window.width() * (0.8 - i as f32 * 0.09), 9.0)), 4.0,
                if light { Color32::from_rgb(214, 220, 230) } else { Color32::from_rgb(70, 76, 90) });
        }
    }

    fn render(name: &str, size: egui::Vec2, light: bool, full: bool, prepare: impl FnOnce(&mut Screen), click: Option<&str>) {
        let Some(folder) = std::env::var_os("LINXIQ_UI_PREVIEW") else { return };
        let mut screen = screen();
        prepare(&mut screen);
        let mut ready = false;
        let mut harness = egui_kittest::Harness::builder().with_size(size).with_pixels_per_point(2.0).with_step_dt(1.0 / 30.0).wgpu()
            .build_ui(move |ui| {
                if !ready {
                    crate::gfx::install_fonts(ui.ctx());
                    ui.ctx().set_theme(egui::Theme::Dark);
                    style(ui.ctx());
                    ready = true;
                    return;
                }
                backdrop(ui, light);
                screen.draw_ui(ui.ctx(), full);
            });
        harness.run_steps(12);
        if let Some(label) = click {
            harness.get_by_label(label).click();
            harness.run_steps(12);
        }
        let image = harness.render().expect("render");
        let path = std::path::Path::new(&folder).join(format!("bar-{name}.png"));
        image.save(&path).expect("save");
        eprintln!("{}", path.display());
    }

    #[test]
    #[ignore = "writes images for reviewing the look; set LINXIQ_UI_PREVIEW"]
    fn bar_preview() {
        let wide = vec2(1100.0, 640.0);
        for light in [true, false] {
            let tone = if light { "light" } else { "dark" };
            render(&format!("watching-{tone}"), wide, light, false, |_| {}, None);
            render(&format!("control-{tone}"), wide, light, true, |s| { s.control = true; s.holder = "me".into() }, None);
            render(&format!("hidden-{tone}"), wide, light, false, |s| s.bar_until = None, None);
        }
        render("menu-picture", wide, true, false, |_| {}, Some("画面：显示器、画质、缩放"));
        render("menu-keyboard", wide, true, false, |s| { s.control = true; s.holder = "me".into() }, Some("键盘与组合键"));
        render("menu-more", wide, false, false, |s| { s.control = true; s.holder = "me".into() }, Some("更多"));
        render("connecting", wide, true, false, |s| { s.shown = 0; s.phase = "正在连接…".into() }, None);
        render("agent", wide, true, false, |s| { s.holder = "agent".into(); s.agent_step = Some("打开系统设置".into()) }, None);
        render("error", wide, false, false, |s| s.error = Some("画面中断：对方电脑没有响应".into()), None);
        render("narrow", vec2(440.0, 300.0), true, false, |_| {}, None);
        render("narrow-more", vec2(440.0, 420.0), true, false, |_| {}, Some("更多"));
        render("notice", wide, false, false, |s| {
            s.notices.push(crate::Notice { text: "截图已保存：MacBook Pro 2026-12-04.png".into(), error: false, until: Instant::now() + Duration::from_secs(60) });
        }, None);
        render("confirm", wide, true, false, |s| { s.control = true; s.holder = "me".into(); s.confirm = Some("restart") }, None);
    }
}

/// The toolbar comes out at the top edge over it and folds away after the pointer leaves (no picture needed).
#[cfg(test)]
mod auto_hide {
    use super::*;
    use crate::prefs::Prefs;
    use egui_kittest::kittest::Queryable;

    fn harness() -> egui_kittest::Harness<'static, Screen> {
        let mut screen = Screen::blank(None, Prefs::blank(), false);
        screen.phase.clear();
        screen.shown = 10;
        egui_kittest::Harness::builder().with_size(vec2(1000.0, 600.0)).allow_missing_glyphs()
            .build_ui_state(|ui, screen: &mut Screen| screen.draw_ui(ui.ctx(), false), screen)
    }

    fn out(harness: &egui_kittest::Harness<'static, Screen>) -> bool { harness.query_by_label("接管").is_some() }

    #[test]
    fn the_top_edge_brings_the_toolbar_out_and_it_folds_away_after() {
        let mut harness = harness();
        harness.run_steps(3);
        assert!(!out(&harness), "folded at first, the handle only");
        assert!(harness.query_by_label("工具栏").is_some());
        // The top edge away from the toolbar's span does nothing.
        harness.hover_at(pos2(40.0, 2.0));
        harness.run_steps(3);
        assert!(!out(&harness));
        harness.hover_at(pos2(500.0, 2.0));
        harness.run_steps(3);
        assert!(out(&harness), "out at the top edge over it");
        harness.hover_at(pos2(500.0, 400.0));
        harness.run_steps(3);
        assert!(out(&harness), "stays a moment after the pointer left");
        std::thread::sleep(LINGER + Duration::from_millis(100));
        harness.run_steps(12);
        assert!(!out(&harness), "folded once the moment passed");
    }

    #[test]
    fn a_hidden_standby_window_asks_for_no_frames() {
        // Connecting, no picture yet: the badge spins while shown, and so asks for the next frame.
        let mut shown = egui_kittest::Harness::builder().with_size(vec2(1000.0, 600.0)).allow_missing_glyphs()
            .build_ui_state(|ui, screen: &mut Screen| screen.draw_ui(ui.ctx(), false), Screen::blank(None, Prefs::blank(), false));
        shown.run_steps(8);
        assert!(shown.ctx.has_requested_repaint(), "the spinner animates while the window shows");
        let mut hidden = egui_kittest::Harness::builder().with_size(vec2(1000.0, 600.0)).allow_missing_glyphs()
            .build_ui_state(|ui, screen: &mut Screen| screen.draw_ui(ui.ctx(), false), Screen::blank(None, Prefs::blank(), true));
        hidden.run_steps(8);
        assert!(!hidden.ctx.has_requested_repaint(), "a hidden standby window settles");
    }

    #[test]
    fn what_needs_the_person_keeps_it_out() {
        let mut harness = harness();
        harness.state_mut().error = Some("画面中断".into());
        harness.run_steps(3);
        assert!(harness.query_by_label("断开连接").is_some());
        harness.state_mut().error = None;
        harness.state_mut().prefs.pinned = true;
        harness.run_steps(3);
        assert!(out(&harness), "pinned");
    }
}
