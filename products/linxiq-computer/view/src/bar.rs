//! The viewer's compact toolbar, connection state, and session actions. In full screen the toolbar
//! can fold away; windowed sessions keep their controls in a strip above the video.
use crate::prefs::Scale;
use crate::{emit, human, local, Screen};
use egui::{Align2, Button, Color32, Frame, Id, Margin, Order, RichText, Stroke};
use egui_winit::winit::window::{Fullscreen, Window, WindowLevel};
use serde_json::json;
use std::time::{Duration, Instant};

const GREEN: Color32 = Color32::from_rgb(88, 200, 128);
const AMBER: Color32 = Color32::from_rgb(240, 178, 64);
const RED: Color32 = Color32::from_rgb(236, 98, 88);
const GREY: Color32 = Color32::from_rgb(150, 154, 160);

fn note(fill: Color32) -> Frame {
    Frame::new().fill(fill).corner_radius(8).inner_margin(Margin::symmetric(12, 6)).stroke(Stroke::new(1.0, Color32::from_gray(70)))
}

fn weak(text: impl Into<String>) -> RichText { RichText::new(text).color(GREY) }

pub(crate) const TOOLBAR_HEIGHT: f32 = 44.0;

/// Key combinations for the 键盘 menu, as the remote computer's system names them.
fn combos(platform: &str) -> &'static [(&'static str, &'static [&'static str])] {
    if platform == "darwin" {
        &[("⌘Tab　切换应用", &["MetaLeft", "Tab"]), ("⌘空格　聚焦搜索", &["MetaLeft", "Space"]), ("⌘⌥Esc　强制退出", &["MetaLeft", "AltLeft", "Escape"]),
          ("⌘⇧3　截屏", &["MetaLeft", "ShiftLeft", "Digit3"]), ("⌘Q　退出应用", &["MetaLeft", "KeyQ"])]
    } else {
        &[("Win　开始菜单", &["MetaLeft"]), ("Alt+Tab　切换窗口", &["AltLeft", "Tab"]), ("Ctrl+Shift+Esc　任务管理器", &["ControlLeft", "ShiftLeft", "Escape"]),
          ("Win+D　显示桌面", &["MetaLeft", "KeyD"]), ("Win+E　文件资源管理器", &["MetaLeft", "KeyE"]), ("Win+R　运行", &["MetaLeft", "KeyR"]),
          ("Alt+F4　关闭窗口", &["AltLeft", "F4"]), ("PrtSc　截屏", &["PrintScreen"])]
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
    ("Ctrl+Alt+Enter", "全屏或退出全屏"), ("Ctrl+Alt+M", "显示菜单栏"),
];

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

    pub(crate) fn draw_ui(&mut self, ctx: &egui::Context, window: &Window) {
        self.paint_pointer(ctx);
        let now = Instant::now();
        let full = window.fullscreen().is_some();
        let pointer_y = self.cursor.map(|c| (c.y / window.scale_factor()) as f32);
        // Out: pinned, a menu or the bar under the pointer, before the first picture, the pointer at the top (in full
        // screen only at the very edge, and not while the ball is there to click), or a moment after any of those.
        let near_top = pointer_y.is_some_and(|y| y < 2.0);
        let want = !full || self.prefs.pinned || egui::Popup::is_any_open(ctx) || self.bar_hovered ||
            self.shown == 0 || near_top || self.confirm.is_some() || self.assistance.is_object() || !self.phase.is_empty() || self.error.is_some();
        if want { self.bar_until = Some(now + Duration::from_millis(1500)) }
        let out = want || self.bar_until.is_some_and(|until| now < until);
        if !want { if let Some(until) = self.bar_until.filter(|until| now < *until) { ctx.request_repaint_after(until - now) } }

        let mut below = if full { 44.0 } else { 18.0 };
        if out {
            let width = ctx.content_rect().width();
            let minimal = width < 340.0;
            let shown = egui::Area::new(Id::unique("bar")).order(Order::Foreground)
                .anchor(Align2::LEFT_TOP, [0.0, 0.0]).show(ctx, |ui| {
                    Frame::new().fill(Color32::from_rgb(23, 26, 32)).inner_margin(Margin::symmetric(10, 0)).show(ui, |ui| {
                        ui.allocate_ui_with_layout(egui::vec2((width - 20.0).max(1.0), TOOLBAR_HEIGHT),
                            egui::Layout::left_to_right(egui::Align::Center), |ui| {
                            let compact = width < 700.0;
                            self.status(ui, if minimal { (width - 68.0).max(40.0) }
                                else if compact { (width * 0.42).clamp(145.0, 255.0) } else { 274.0 }, minimal);
                            ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                                if !minimal && ui.add(Button::new(RichText::new(if self.shown == 0 { "取消" } else { "断开" }).color(RED)).frame(false))
                                    .on_hover_text("关闭远程窗口").clicked() { self.quit = true; }
                                self.more(ui, window, compact, minimal);
                                if !compact {
                                    if ui.button(self.full_label(window)).clicked() { Self::toggle_full(window); }
                                    ui.menu_button("画质", |ui| self.quality_menu(ui));
                                }
                                if !minimal { ui.menu_button(if self.prefs.scale == Scale::Original { "1:1" } else { "缩放" }, |ui| self.scale_menu(ui)); }
                                if !compact && self.displays.len() > 1 {
                                    ui.menu_button("切屏", |ui| self.display_menu(ui));
                                }
                            });
                        });
                    });
                });
            self.bar_hovered = shown.response.contains_pointer();
            below = shown.response.rect.bottom() + 6.0;
        } else {
            self.bar_hovered = false;
            if full && self.prefs.ball {
                egui::Area::new(Id::unique("ball")).order(Order::Foreground).anchor(Align2::CENTER_TOP, [0.0, 6.0]).show(ctx, |ui| {
                    let ball = Button::new("菜单").min_size(egui::vec2(44.0, 28.0)).corner_radius(8)
                        .fill(Color32::from_rgba_unmultiplied(30, 32, 36, 220));
                    if ui.add(ball).on_hover_text("菜单（Ctrl+Alt+M）").clicked() { self.bar_until = Some(now + Duration::from_secs(3)) }
                });
            }
        }
        self.notes(ctx, below, out);
        if self.assistance.is_object() {
            let margin = if ctx.content_rect().width() < 340.0 { 6.0 } else { 16.0 };
            egui::Area::new(Id::unique("agent-assistance")).order(Order::Foreground).constrain(false)
                .anchor(Align2::RIGHT_TOP, [-margin, below + 9.0]).show(ctx, |ui| {
                    Frame::new().fill(Color32::from_rgb(26, 29, 30)).stroke(Stroke::new(1.0, AMBER))
                        .corner_radius(8).inner_margin(Margin::same(14)).show(ui, |ui| {
                        ui.set_max_width((ctx.content_rect().width() - 2.0 * margin - 30.0).clamp(60.0, 340.0));
                        let room = (ctx.content_rect().height() - below - 44.0).max(22.0);
                        egui::ScrollArea::vertical().max_height(room).show(ui, |ui| {
                            let title = if self.assistance["phase"] == "preparing" { "正在发起人工求助" } else if self.assistance["phase"] == "claimed" {
                                if self.control { "你已接管这一步" } else { "被控端已接管这一步" }
                            } else if self.assistance["localBusy"] == true { "等待本机用户交还" } else { "AI 请求协助" };
                            ui.label(RichText::new(title).color(AMBER).strong().size(17.0));
                            ui.label(format!("目标设备  {}", self.title));
                            ui.label(self.assistance["reason"].as_str().unwrap_or(""));
                            if self.assistance["claiming"] == true {
                                ui.label("正在准备远程输入…");
                            } else if self.assistance["phase"] == "pending" && self.assistance["localBusy"] != true {
                                ui.label("点工具栏的「接管」，完成后交还给 AI。");
                            }
                        });
                    });
                });
        }
        self.panels(ctx);
        self.confirmation(ctx);
    }

    /// The state's colour: red on an error, amber while connecting or relayed, green otherwise.
    fn dot(&self) -> Color32 {
        if self.error.is_some() { RED } else if !self.phase.is_empty() || self.stats["relay"] == true { AMBER } else { GREEN }
    }

    fn status(&mut self, ui: &mut egui::Ui, width: f32, minimal: bool) {
        let (badge, color) = if self.error.is_some() { ("连接出错".to_owned(), RED) }
            else if !self.phase.is_empty() { (self.phase.clone(), AMBER) }
            else {
                match self.holder.as_str() {
                    "me" if !self.input_ready => ("正在启用控制".to_owned(), AMBER),
                    "me" => ("正在控制".to_owned(), GREEN), "agent" => ("AI 操作中".to_owned(), AMBER),
                    "person" if self.who.as_deref() == Some("本机用户") => ("被控端已接管".to_owned(), AMBER),
                    "person" => ("他人控制中".to_owned(), AMBER), _ => ("仅查看".to_owned(), GREY),
                }
            };
        let holder = self.holder_line();
        ui.allocate_ui_with_layout(egui::vec2(width, ui.spacing().interact_size.y), egui::Layout::left_to_right(egui::Align::Center), |ui| {
            if !minimal {
                ui.add_sized([width * 0.40, ui.spacing().interact_size.y],
                    egui::Label::new(RichText::new(&self.title).strong()).truncate()).on_hover_text(&self.title);
                ui.label(RichText::new("●").color(self.dot()));
            }
            if (!minimal && width >= 190.0) || !self.can_control || !self.phase.is_empty() || self.error.is_some() {
                ui.add(egui::Label::new(RichText::new(badge).color(color)).truncate()).on_hover_text(&holder);
            }
            if self.can_control && self.phase.is_empty() && self.error.is_none() {
                let label = if self.wants_takeover() { "接管" } else { "交还给 AI" };
                if ui.add_enabled(self.can_toggle_control(), Button::new(label))
                    .on_hover_text(format!("{holder}（Ctrl+Alt+H）")).clicked() { self.toggle_control(); }
            }
        });
    }

    fn display_menu(&mut self, ui: &mut egui::Ui) {
        ui.set_min_width(200.0);
        for (index, display) in self.displays.clone().iter().enumerate() {
            let id = display["id"].as_str().unwrap_or("");
            let label = format!("显示器 {}{}　{}×{}", index + 1, if display["primary"] == true { "（主）" } else { "" }, display["width"], display["height"]);
            if ui.radio(self.display.as_deref() == Some(id), label).clicked() { self.set_display(id); ui.close() }
        }
        ui.label(weak("Ctrl+Alt+← / → 切换"));
    }

    fn scale_menu(&mut self, ui: &mut egui::Ui) {
        for (scale, text) in [(Scale::Fit, "适应窗口"), (Scale::Original, "1:1 像素"), (Scale::Stretch, "铺满窗口")] {
            if ui.radio(self.prefs.scale == scale, text).clicked() { self.prefs.scale = scale; self.prefs.save(); ui.close() }
        }
    }

    fn full_label(&self, window: &Window) -> &'static str {
        if window.fullscreen().is_some() { "退出全屏" } else { "全屏" }
    }

    fn toggle_full(window: &Window) {
        window.set_fullscreen(if window.fullscreen().is_some() { None } else { Some(Fullscreen::Borderless(None)) });
    }

    fn quality_menu(&mut self, ui: &mut egui::Ui) {
        for (quality, text, hint) in [("smooth", "流畅", "30 帧，最宽 1280，省流量"), ("balanced", "平衡", "适合文字办公，兼顾带宽"), ("sharp", "清晰", "60 帧，最高 3840 像素宽")] {
            if ui.radio(self.quality == quality, text).on_hover_text(hint).clicked() { self.set_quality(quality); ui.close() }
        }
    }

    fn more(&mut self, ui: &mut egui::Ui, window: &Window, compact: bool, minimal: bool) {
        ui.menu_button("更多", |ui| {
            ui.set_min_width(if minimal { 120.0 } else { 200.0 });
            if minimal {
                if ui.button(if self.shown == 0 { "取消连接" } else { "断开连接" }).clicked() { self.quit = true; ui.close(); }
                ui.menu_button("缩放", |ui| self.scale_menu(ui));
            }
            // Give back an existing ordinary hold without accepting a request that arrived later.
            if self.control && self.assistance["phase"] == "pending" && ui.button("交还给 AI").clicked() {
                self.release_all();
                emit(json!({"type":"control","take":false,"assistance":null}));
                ui.close();
            }
            if compact {
                if self.displays.len() > 1 { ui.menu_button("切屏", |ui| self.display_menu(ui)); }
                ui.menu_button("画质", |ui| self.quality_menu(ui));
                if ui.button(self.full_label(window)).clicked() { Self::toggle_full(window); ui.close(); }
                ui.separator();
            }
            if ui.button("连接详情…").clicked() { self.prefs.stats = !self.prefs.stats; self.prefs.save(); ui.close(); }
            self.secondary_tools(ui);
            ui.separator();
            if ui.checkbox(&mut self.prefs.pinned, "全屏时固定工具栏").changed() { self.prefs.save() }
            if ui.checkbox(&mut self.prefs.on_top, "窗口置顶").changed() {
                window.set_window_level(if self.prefs.on_top { WindowLevel::AlwaysOnTop } else { WindowLevel::Normal });
                self.prefs.save();
            }
            if ui.checkbox(&mut self.prefs.ball, "全屏时显示菜单入口").changed() { self.prefs.save() }
            if ui.button("快捷键…").clicked() { self.help_open = true; ui.close() }
        });
    }

    fn secondary_tools(&mut self, ui: &mut egui::Ui) {
        let windows = self.remote_platform == "win32";
        ui.menu_button("键盘", |ui| {
            ui.set_min_width(250.0);
            if cfg!(windows) && ui.checkbox(&mut self.prefs.system_keys, "发送系统快捷键（Win、Alt+Tab…）").on_hover_text("打开时这些键发给对方电脑，不在本机生效").changed() {
                self.prefs.save();
                self.sync_capture();
            }
            if cfg!(target_os = "macos") && self.remote_platform != "darwin" && !self.remote_platform.is_empty() {
                ui.checkbox(&mut self.cmd_as_ctrl, "把 ⌘ 当作 Ctrl").on_hover_text("⌘C、⌘V 在对方电脑上就是 Ctrl+C、Ctrl+V");
            }
            ui.separator();
            ui.label(weak(if self.control { "发送组合键" } else { "接管后可以发送组合键" }));
            let control = self.control;
            ui.add_enabled_ui(control, |ui| {
                if windows && ui.add(Button::new("Ctrl+Alt+Del　安全选项").shortcut_text("Ctrl+Alt+End")).clicked() { self.send(json!({ "t": "sas" })); ui.close() }
                for (label, keys) in combos(&self.remote_platform) {
                    if ui.button(*label).clicked() { self.combo(keys); ui.close() }
                }
            });
        });

        ui.menu_button("工具", |ui| {
            ui.set_min_width(230.0);
            if self.file_exchange {
                if ui.button("文件传输…").clicked() { self.files_open = true; ui.close() }
                if ui.checkbox(&mut self.prefs.clipboard, "同步剪贴板").on_hover_text("在两台电脑之间复制粘贴文字和图片").changed() { self.prefs.save() }
            }
            let sound = self.receiver.as_ref().is_some_and(|r| r.has_audio());
            let mut playing = !self.prefs.muted;
            if ui.add_enabled(sound, egui::Checkbox::new(&mut playing, "播放对方电脑的声音")).changed() {
                self.prefs.muted = !playing;
                self.prefs.save();
                if let Some(receiver) = &self.receiver { receiver.set_muted(self.prefs.muted) }
            }
            if !sound { ui.label(weak("对方电脑没有声音传过来")); }
            if ui.button("截图保存到桌面").clicked() { self.want_screenshot = true; ui.close() }
        });

        if !self.power.is_empty() {
            ui.menu_button("电脑", |ui| {
                ui.set_min_width(200.0);
                if !self.control { ui.label(weak("接管后才能锁定、重启或关机")); }
                let (power, platform, control) = (self.power.clone(), self.remote_platform.clone(), self.control);
                ui.add_enabled_ui(control, |ui| {
                    for action in &power {
                        let label = power_label(action, &platform);
                        if label.is_empty() { continue }
                        if ui.button(label).clicked() {
                            match action.as_str() {
                                "lock" => emit(json!({ "type": "power", "action": "lock" })),
                                "logoff" => self.confirm = Some("logoff"), "restart" => self.confirm = Some("restart"),
                                "shutdown" => self.confirm = Some("shutdown"), "sleep" => self.confirm = Some("sleep"), _ => {}
                            }
                            ui.close();
                        }
                    }
                });
            });
        }

    }

    /// Lines under the bar: an error, the picture coming back, the Agent working, files copied there, results.
    /// `bar_out`: the bar shows the phase itself (connecting, switching), so it is not repeated here.
    fn notes(&mut self, ctx: &egui::Context, top: f32, bar_out: bool) {
        let agent = self.holder == "agent";
        let offer = self.offer.clone().filter(|_| self.control);
        let running = self.transfers.iter().rev().find(|t| t.finished.is_none() && t.error.is_none()).map(|t| (t.up, t.name.clone(), t.done, t.total));
        let phase = !self.phase.is_empty() && self.shown > 0 && !bar_out;
        if self.error.is_none() && !phase && !agent && offer.is_none() && running.is_none() && self.notices.is_empty() { return }
        egui::Area::new(Id::unique("notes")).order(Order::Foreground).anchor(Align2::CENTER_TOP, [0.0, top]).show(ctx, |ui| {
            ui.vertical_centered(|ui| {
                ui.spacing_mut().item_spacing.y = 6.0;
                if let Some(error) = &self.error { note(Color32::from_rgb(80, 34, 32)).show(ui, |ui| ui.label(RichText::new(error).color(Color32::WHITE))); }
                if phase { note(Color32::from_rgba_unmultiplied(40, 42, 48, 235)).show(ui, |ui| ui.horizontal(|ui| { ui.spinner(); ui.label(&self.phase) })); }
                if agent {
                    note(Color32::from_rgba_unmultiplied(70, 52, 20, 235)).show(ui, |ui| ui.horizontal(|ui| {
                        ui.label(RichText::new(self.holder_line()).color(Color32::WHITE));
                    }));
                }
                if let Some((id, label)) = offer {
                    note(Color32::from_rgba_unmultiplied(40, 42, 48, 235)).show(ui, |ui| ui.horizontal(|ui| {
                        ui.label(format!("对方复制了 {label}"));
                        if ui.button("下载到本机").clicked() { self.offer = None; emit(json!({ "type": "files-get", "offer": id })) }
                        if ui.small_button("✕").clicked() { self.offer = None }
                    }));
                }
                if let Some((up, name, done, total)) = running {
                    note(Color32::from_rgba_unmultiplied(40, 42, 48, 235)).show(ui, |ui| ui.horizontal(|ui| {
                        ui.label(format!("{} {name}", if up { "↑ 上传" } else { "↓ 下载" }));
                        let fraction = if total > 0.0 { (done / total) as f32 } else { 0.0 };
                        ui.add(egui::ProgressBar::new(fraction).desired_width(140.0).text(format!("{} / {}", human(done), human(total))));
                    }));
                }
                for notice in &self.notices {
                    let fill = if notice.error { Color32::from_rgb(80, 34, 32) } else { Color32::from_rgba_unmultiplied(28, 60, 40, 235) };
                    note(fill).show(ui, |ui| ui.label(RichText::new(&notice.text).color(Color32::WHITE)));
                }
            });
        });
    }

    fn panels(&mut self, ctx: &egui::Context) {
        if self.prefs.stats {
            let mut open = true;
            egui::Window::new("网络状态").open(&mut open).default_pos([12.0, 60.0]).resizable(false).collapsible(false).show(ctx, |ui| {
                let s = &self.stats;
                let text = |v: &serde_json::Value, unit: &str| v.as_f64().map(|n| format!("{n:.0}{unit}")).unwrap_or_else(|| "—".into());
                let connection = match (s["relay"].as_bool(), s["localType"].as_str(), s["remoteType"].as_str()) {
                    (Some(true), ..) => "中继（经服务器转发）".to_string(),
                    (Some(false), Some(l), Some(r)) => format!("直连（{l} → {r}）"),
                    _ => s["connection"].as_str().unwrap_or("—").to_string(),
                };
                egui::Grid::new("stats").num_columns(2).spacing([18.0, 4.0]).show(ui, |ui| {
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
                            ui.add(egui::ProgressBar::new(fraction).text(format!("{} / {}", human(t.done), human(t.total))));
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
        let modal = egui::Modal::new(Id::unique("confirm")).show(ctx, |ui| {
            ui.set_width(340.0);
            ui.heading(title);
            ui.add_space(4.0);
            ui.label(body);
            ui.add_space(10.0);
            ui.horizontal(|ui| {
                if ui.button(RichText::new(ok).color(RED)).clicked() { choice = Some(true) }
                if ui.button("取消").clicked() { choice = Some(false) }
            });
        });
        if modal.should_close() && choice.is_none() { choice = Some(false) }
        if let Some(yes) = choice {
            if yes { emit(json!({ "type": "power", "action": action })) }
            self.confirm = None;
        }
    }
}
