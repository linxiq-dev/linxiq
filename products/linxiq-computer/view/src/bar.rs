//! The remote window's floating menu bar, as in UU 远程: one strip at the top with the connection's state and seven
//! menus (控制 · 屏幕 · 画质 · 键盘 · 工具 · 电脑 · 更多) and 断开. It comes out when the pointer reaches the top of
//! the window and folds away a moment after it leaves (固定菜单栏 keeps it); in full screen it is a small ball to
//! click. Under it: what is happening (reconnecting, the Agent's step, a file copied there, a result). Panels:
//! 网络状态, 文件传输, 快捷键; a confirmation before signing out, restarting, shutting down or sleep.
use crate::prefs::Scale;
use crate::{emit, human, local, Screen};
use egui::{Align2, Button, Color32, CornerRadius, Frame, Id, Margin, Order, RichText, Stroke};
use egui_winit::winit::window::{Fullscreen, Window, WindowLevel};
use serde_json::json;
use std::time::{Duration, Instant};

const GREEN: Color32 = Color32::from_rgb(88, 200, 128);
const AMBER: Color32 = Color32::from_rgb(240, 178, 64);
const RED: Color32 = Color32::from_rgb(236, 98, 88);
const GREY: Color32 = Color32::from_rgb(150, 154, 160);

fn panel() -> Frame {
    Frame::new().fill(Color32::from_rgba_unmultiplied(30, 32, 36, 240)).corner_radius(10).inner_margin(Margin::symmetric(10, 6))
        .stroke(Stroke::new(1.0, Color32::from_gray(64)))
}

fn note(fill: Color32) -> Frame {
    Frame::new().fill(fill).corner_radius(8).inner_margin(Margin::symmetric(12, 6)).stroke(Stroke::new(1.0, Color32::from_gray(70)))
}

fn weak(text: impl Into<String>) -> RichText { RichText::new(text).color(GREY) }

/// The state strip's width: the menus stay where they are while its text changes.
const STATUS_WIDTH: f32 = 300.0;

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
        let now = Instant::now();
        let full = window.fullscreen().is_some();
        let pointer_y = self.cursor.map(|c| (c.y / window.scale_factor()) as f32);
        // Out: pinned, a menu or the bar under the pointer, before the first picture, the pointer at the top (in full
        // screen only at the very edge, and not while the ball is there to click), or a moment after any of those.
        let near_top = pointer_y.is_some_and(|y| y < if full { 2.0 } else { 44.0 }) && !(full && self.prefs.ball);
        let want = self.prefs.pinned || egui::Popup::is_any_open(ctx) || self.bar_hovered || self.shown == 0 || near_top || self.confirm.is_some();
        if want { self.bar_until = Some(now + Duration::from_millis(1500)) }
        let out = want || self.bar_until.is_some_and(|until| now < until);
        if !want { if let Some(until) = self.bar_until.filter(|until| now < *until) { ctx.request_repaint_after(until - now) } }

        let mut below = if full { 44.0 } else { 18.0 };
        if out {
            let shown = egui::Area::new(Id::unique("bar")).order(Order::Foreground).anchor(Align2::CENTER_TOP, [0.0, 6.0]).show(ctx, |ui| {
                panel().show(ui, |ui| ui.horizontal(|ui| {
                    self.status(ui);
                    ui.separator();
                    self.menus(ui, window);
                    ui.separator();
                    if ui.add(Button::new(RichText::new("断开").color(RED))).on_hover_text("关闭远程窗口").clicked() { self.quit = true }
                }));
            });
            self.bar_hovered = shown.response.contains_pointer();
            below = shown.response.rect.bottom() + 6.0;
        } else {
            self.bar_hovered = false;
            if full {
                if self.prefs.ball {
                    egui::Area::new(Id::unique("ball")).order(Order::Foreground).anchor(Align2::CENTER_TOP, [0.0, 6.0]).show(ctx, |ui| {
                        let ball = Button::new(RichText::new("☰").size(16.0)).min_size(egui::vec2(40.0, 30.0)).corner_radius(15)
                            .fill(Color32::from_rgba_unmultiplied(30, 32, 36, 220)).stroke(Stroke::new(1.0, Color32::from_gray(80)));
                        if ui.add(ball).on_hover_text("菜单（Ctrl+Alt+M）").clicked() { self.bar_until = Some(now + Duration::from_secs(3)) }
                    });
                }
            } else {
                // A small tab at the top: the bar is there.
                egui::Area::new(Id::unique("handle")).order(Order::Foreground).anchor(Align2::CENTER_TOP, [0.0, 0.0]).interactable(false).show(ctx, |ui| {
                    Frame::new().fill(Color32::from_rgba_unmultiplied(30, 32, 36, 200)).corner_radius(CornerRadius { nw: 0, ne: 0, sw: 8, se: 8 }).inner_margin(Margin::symmetric(14, 1))
                        .show(ui, |ui| ui.label(RichText::new("▾").size(11.0).color(self.dot())));
                });
            }
        }
        self.notes(ctx, below, out);
        self.panels(ctx);
        self.confirmation(ctx);
    }

    /// The state's colour: red on an error, amber while connecting or relayed, green otherwise.
    fn dot(&self) -> Color32 {
        if self.error.is_some() { RED } else if !self.phase.is_empty() || self.stats["relay"] == true { AMBER } else { GREEN }
    }

    fn status(&mut self, ui: &mut egui::Ui) {
        let line = if self.error.is_some() { "连接出错".to_string() } else if !self.phase.is_empty() { self.phase.clone() } else {
            let rtt = self.stats["rttMs"].as_f64().or(self.stats["pairRttMs"].as_f64()).map(|r| format!(" · {r:.0} ms")).unwrap_or_default();
            format!("{:.0} 帧{rtt}{}", self.fps, if self.stats["relay"] == true { " · 中继" } else { "" })
        };
        let (badge, color) = match self.holder.as_str() {
            "me" => ("控制中".to_string(), GREEN), "agent" => ("AI 操作中".to_string(), AMBER),
            "person" => (format!("{} 控制中", self.who.as_deref().unwrap_or("其他人")), AMBER), _ => ("仅查看".to_string(), GREY),
        };
        let holder = self.holder_line();
        // A fixed width: the name and the state line are cut short rather than push the menus around.
        ui.allocate_ui_with_layout(egui::vec2(STATUS_WIDTH, ui.spacing().interact_size.y), egui::Layout::left_to_right(egui::Align::Center), |ui| {
            ui.set_min_width(STATUS_WIDTH);
            ui.label(RichText::new("●").color(self.dot()));
            ui.add(egui::Label::new(RichText::new(&self.title).strong()).truncate()).on_hover_text(&self.title);
            ui.add(egui::Label::new(RichText::new(badge).color(color).small())).on_hover_text(holder);
            ui.add(egui::Label::new(RichText::new(line).color(GREY).small()).truncate()).on_hover_text("画质菜单里可以打开网络状态");
        });
    }

    fn menus(&mut self, ui: &mut egui::Ui, window: &Window) {
        let windows = self.remote_platform == "win32";
        ui.menu_button(if self.can_control { "控制" } else { "仅查看" }, |ui| {
            ui.set_min_width(230.0);
            ui.label(weak(self.holder_line()));
            ui.separator();
            if self.control {
                if ui.add(Button::new("交还控制").shortcut_text("Ctrl+Alt+H")).clicked() { self.toggle_control(); ui.close() }
                ui.label(weak("交还后只看不操作，AI 可以接着做"));
            } else if !self.can_control {
                ui.label(weak("此组织共享权限为仅查看"));
            } else if ui.add(Button::new("接管控制").shortcut_text("Ctrl+Alt+H")).clicked() { self.toggle_control(); ui.close() }
        });

        ui.menu_button("屏幕", |ui| {
            ui.set_min_width(230.0);
            let displays = self.displays.clone();
            if displays.len() > 1 {
                for (index, display) in displays.iter().enumerate() {
                    let id = display["id"].as_str().unwrap_or("");
                    let label = format!("显示器 {}{}　{}×{}", index + 1, if display["primary"] == true { "（主）" } else { "" }, display["width"], display["height"]);
                    if ui.radio(self.display.as_deref() == Some(id), label).clicked() { self.set_display(id); ui.close() }
                }
                ui.label(weak("Ctrl+Alt+← / → 切换"));
            } else {
                ui.label(weak(if displays.is_empty() { "显示对方的主显示器" } else { "对方只有一块显示器" }));
            }
            ui.separator();
            for (scale, text) in [(Scale::Fit, "适应窗口"), (Scale::Original, "原始大小（一比一）"), (Scale::Stretch, "铺满窗口")] {
                if ui.radio(self.prefs.scale == scale, text).clicked() { self.prefs.scale = scale; self.prefs.save(); ui.close() }
            }
            ui.separator();
            let full = window.fullscreen().is_some();
            if ui.add(Button::new(if full { "退出全屏" } else { "全屏" }).shortcut_text("Ctrl+Alt+Enter")).clicked() {
                window.set_fullscreen(if full { None } else { Some(Fullscreen::Borderless(None)) });
                ui.close();
            }
        });

        ui.menu_button("画质", |ui| {
            ui.set_min_width(250.0);
            for (quality, text, hint) in [("smooth", "流畅", "30 帧，最宽 1280，省流量"), ("balanced", "平衡", "60 帧，最宽 1920（推荐）"), ("sharp", "清晰", "60 帧，原始分辨率，码率最高 30 Mbps")] {
                if ui.radio(self.quality == quality, format!("{text}　")).on_hover_text(hint).clicked() { self.set_quality(quality); ui.close() }
                ui.label(weak(hint));
            }
            ui.separator();
            if ui.checkbox(&mut self.prefs.stats, "显示网络状态").changed() { self.prefs.save() }
        });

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

        ui.menu_button("更多", |ui| {
            ui.set_min_width(200.0);
            if ui.checkbox(&mut self.prefs.pinned, "固定菜单栏").changed() { self.prefs.save() }
            if ui.checkbox(&mut self.prefs.on_top, "窗口置顶").changed() {
                window.set_window_level(if self.prefs.on_top { WindowLevel::AlwaysOnTop } else { WindowLevel::Normal });
                self.prefs.save();
            }
            if ui.checkbox(&mut self.prefs.ball, "全屏时显示悬浮球").on_hover_text("关掉后，全屏时把鼠标移到屏幕最上沿或按 Ctrl+Alt+M 打开菜单").changed() { self.prefs.save() }
            ui.separator();
            if ui.button("快捷键…").clicked() { self.help_open = true; ui.close() }
        });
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
                        if self.can_control && ui.button("接管").on_hover_text("让 AI 停下，由你来操作（Ctrl+Alt+H）").clicked() { emit(json!({ "type": "control", "take": true })) }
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
