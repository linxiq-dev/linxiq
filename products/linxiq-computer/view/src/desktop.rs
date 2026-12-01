//! The native device list and settings window. The runtime owns permissions and connections.
use crate::gfx::{self, Blank, Gfx};
use crate::stream::emit;
use crate::{browsers::Browsers, signin::SignIn};
use crate::{read_stdin, winit, Event};
use egui::{Align, Button, Color32, Layout, RichText, Ui};
use serde_json::{json, Value};
use std::path::Path;
use std::sync::Arc;
use std::time::Instant;
use winit::application::ApplicationHandler;
use winit::dpi::LogicalSize;
use winit::event::{StartCause, WindowEvent};
use winit::event_loop::{ActiveEventLoop, ControlFlow, EventLoopProxy};
use winit::window::{Theme, Window, WindowId};

const SECTIONS: [(&str, &str); 5] = [
    ("account", "账户"),
    ("access", "本机接入"),
    ("extensions", "AI 与扩展"),
    ("general", "通用"),
    ("about", "关于与诊断"),
];

#[derive(Clone, Copy, Default, Eq, PartialEq)]
enum Appearance {
    #[default]
    System,
    Light,
    Dark,
}

impl Appearance {
    fn load() -> Self {
        match crate::prefs::folder()
            .and_then(|dir| std::fs::read_to_string(dir.join("appearance")).ok())
            .as_deref()
        {
            Some("light") => Self::Light,
            Some("dark") => Self::Dark,
            _ => Self::System,
        }
    }

    fn save(self) -> std::io::Result<()> {
        let dir =
            crate::prefs::folder().ok_or_else(|| std::io::Error::other("找不到本机设置目录"))?;
        std::fs::create_dir_all(&dir)?;
        let pending = dir.join("appearance.tmp");
        std::fs::write(
            &pending,
            match self {
                Self::System => "system",
                Self::Light => "light",
                Self::Dark => "dark",
            },
        )?;
        std::fs::rename(pending, dir.join("appearance"))
    }

    fn native(self) -> Option<Theme> {
        match self {
            Self::System => None,
            Self::Light => Some(Theme::Light),
            Self::Dark => Some(Theme::Dark),
        }
    }

    fn egui(self) -> egui::ThemePreference {
        match self {
            Self::System => egui::ThemePreference::System,
            Self::Light => egui::ThemePreference::Light,
            Self::Dark => egui::ThemePreference::Dark,
        }
    }
}

pub struct Desktop {
    gfx: Option<Gfx>,
    state: Value,
    page: String,
    settings_page: String,
    searching: bool,
    focus_search: bool,
    query: String,
    row: usize,
    serial: u64,
    pending: Option<u64>,
    error: Option<String>,
    activity: Option<Vec<Value>>,
    confirm_disconnect: bool,
    account: SignIn,
    browsers: Browsers,
    appearance: Appearance,
    wake_at: Option<Instant>,
}

impl Desktop {
    pub fn new(proxy: EventLoopProxy<Event>) -> Self {
        read_stdin(proxy);
        Self {
            gfx: None,
            state: Value::Null,
            page: "devices".into(),
            settings_page: "access".into(),
            searching: false,
            focus_search: false,
            query: String::new(),
            row: 0,
            serial: 0,
            pending: None,
            error: None,
            activity: None,
            confirm_disconnect: false,
            account: SignIn::new(),
            browsers: Browsers::default(),
            appearance: Appearance::load(),
            wake_at: None,
        }
    }

    fn action(&mut self, action: &str, mut fields: Value) {
        if self.pending.is_some() {
            return;
        }
        self.serial += 1;
        self.pending = Some(self.serial);
        self.error = None;
        fields["type"] = json!("action");
        fields["action"] = json!(action);
        fields["id"] = json!(self.serial);
        emit(fields);
    }

    fn switch_page(&mut self, page: &str) {
        self.change_page(page, None);
    }

    fn change_page(&mut self, page: &str, form: Option<&str>) {
        if self.page == page && form.is_none() {
            return;
        }
        if self.page == "account" || page == "account" {
            self.account = SignIn::new();
        }
        if page == "browsers" {
            self.browsers = Browsers::default();
        }
        if SECTIONS.iter().any(|(key, _)| *key == page) {
            self.settings_page = page.to_owned();
        }
        self.page = page.to_owned();
        self.error = None;
        self.confirm_disconnect = false;
        emit(json!({ "type": "page", "tab": page, "page": form }));
        if let Some(gfx) = &self.gfx {
            gfx.window.set_title(if page == "devices" {
                "灵栖远程"
            } else {
                "灵栖远程 · 设置"
            });
        }
    }

    fn line(&mut self, message: Value) {
        match message["type"].as_str() {
            Some("focus") => {
                if let Some(page) = message["tab"].as_str() {
                    let page = if page == "settings" {
                        self.settings_page.clone()
                    } else {
                        page.to_owned()
                    };
                    self.change_page(&page, message["page"].as_str());
                }
                if let Some(gfx) = &self.gfx {
                    gfx.window.set_minimized(false);
                    gfx.window.focus_window();
                }
            }
            Some("state") => self.state = message,
            Some("panel") if message["tab"] == self.page => match self.page.as_str() {
                "account" => self.account.line(message["data"].clone()),
                "browsers" => self.browsers.line(message["data"].clone()),
                _ => {}
            },
            Some("result") if self.pending.is_some() && message["id"].as_u64() == self.pending => {
                self.pending = None;
                self.error = message["error"].as_str().map(str::to_owned);
                if self.error.is_none() {
                    match message["action"].as_str() {
                        Some("activity") => self.activity = message["result"].as_array().cloned(),
                        Some("logs") => {
                            if let Some(path) = message["result"].as_str() {
                                crate::local::open_folder(Path::new(path));
                            }
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
        if let Some(gfx) = &self.gfx {
            gfx.window.request_redraw();
        }
    }

    fn draw(&mut self, ui: &mut Ui) {
        ui.painter()
            .rect_filled(ui.ctx().content_rect(), 0.0, ui.visuals().panel_fill);
        egui::Frame::new()
            .inner_margin(egui::Margin::symmetric(22, 16))
            .show(ui, |ui| {
                if self.page == "devices" {
                    self.devices(ui);
                } else {
                    self.settings(ui);
                }
            });
    }

    fn notice(&self, ui: &mut Ui) {
        if let Some(error) = &self.error {
            ui.colored_label(ui.visuals().error_fg_color, error);
        }
        if self.pending.is_some() {
            ui.label(RichText::new("正在处理…").weak());
        }
    }

    fn devices(&mut self, ui: &mut Ui) {
        let state = self.state.clone();
        let status = &state["status"];
        ui.horizontal(|ui| {
            ui.label(RichText::new("我的设备").size(20.0).strong());
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                if ui.button("设置").clicked() {
                    self.switch_page(&self.settings_page.clone());
                }
                if ui.button("搜索").clicked() {
                    self.searching = !self.searching;
                    self.focus_search = self.searching;
                    self.query.clear();
                    self.row = 0;
                }
            });
        });
        if ui.input_mut(|input| input.consume_key(egui::Modifiers::COMMAND, egui::Key::F)) {
            self.searching = true;
            self.focus_search = true;
        }
        if self.searching {
            ui.horizontal(|ui| {
                let response = ui.add(
                    egui::TextEdit::singleline(&mut self.query)
                        .hint_text("搜索设备")
                        .desired_width(244.0),
                );
                if self.focus_search {
                    response.request_focus();
                    self.focus_search = false;
                }
                if response.changed() {
                    self.row = 0;
                }
                if ui.button("清除").clicked() {
                    self.query.clear();
                    response.request_focus();
                    self.row = 0;
                }
            });
        }
        ui.add_space(8.0);
        self.notice(ui);
        if state.is_null() || state["loading"] == true {
            ui.label(RichText::new("正在读取设备…").weak());
        }
        let signed_out = status["configured"] == false || status["accountRequired"] == true;
        if signed_out {
            ui.label("登录灵栖后可以查看并连接账号中的设备。");
            if ui.button("登录灵栖").clicked() {
                self.switch_page("account");
            }
        } else if let Some(error) = state["listError"].as_str() {
            ui.horizontal(|ui| {
                ui.label(RichText::new(error).weak());
                if ui.button("重试").clicked() {
                    self.action("refresh", json!({}));
                }
            });
        }

        let query = self.query.trim().to_lowercase();
        let mut peers: Vec<&Value> = state["devices"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|peer| text(peer, "name").to_lowercase().contains(&query))
            .collect();
        peers.sort_by(|left, right| {
            let time = |peer: &Value| peer["recent"]["at"].as_u64().unwrap_or(0);
            let online = |peer: &Value| peer["online"] == true;
            time(right)
                .cmp(&time(left))
                .then_with(|| online(right).cmp(&online(left)))
                .then_with(|| {
                    text(left, "name")
                        .to_lowercase()
                        .cmp(&text(right, "name").to_lowercase())
                })
        });
        if peers.is_empty()
            && !signed_out
            && !state.is_null()
            && state["loading"] != true
            && state["listError"].is_null()
        {
            ui.label(
                RichText::new(if query.is_empty() {
                    "在另一台电脑安装灵栖并登录同一账号，设备会显示在这里。"
                } else {
                    "没有匹配的设备。"
                })
                .weak(),
            );
        }
        self.row = self.row.min(peers.len().saturating_sub(1));
        if !peers.is_empty() && !ui.ctx().egui_wants_keyboard_input() {
            if ui.input_mut(|input| input.consume_key(egui::Modifiers::NONE, egui::Key::ArrowDown))
            {
                self.row = (self.row + 1).min(peers.len() - 1);
            }
            if ui.input_mut(|input| input.consume_key(egui::Modifiers::NONE, egui::Key::ArrowUp)) {
                self.row = self.row.saturating_sub(1);
            }
            if ui.input_mut(|input| input.consume_key(egui::Modifiers::NONE, egui::Key::Enter)) {
                let peer = peers[self.row];
                if peer["online"] == true || peer["open"] == true {
                    self.open(peer, can_control(peer));
                }
            }
        }
        let list_height = (ui.available_height() - 48.0).max(80.0);
        ui.allocate_ui_with_layout(
            egui::vec2(ui.available_width(), list_height),
            Layout::top_down(Align::Min),
            |ui| {
                ui.set_min_height(list_height);
                egui::ScrollArea::vertical()
                    .auto_shrink([false, false])
                    .max_height(list_height)
                    .show(ui, |ui| {
                        for (index, peer) in peers.iter().enumerate() {
                            ui.separator();
                            ui.allocate_ui_with_layout(
                                egui::vec2(ui.available_width(), 48.0),
                                Layout::left_to_right(Align::Center),
                                |ui| {
                                    let mut detail = format!(
                                        "{} · {}",
                                        system(peer),
                                        if peer["online"] == true {
                                            "在线"
                                        } else if peer["needsUpgrade"] == true {
                                            "待更新"
                                        } else {
                                            "离线"
                                        }
                                    );
                                    if let Some(org) =
                                        peer["organizationShare"]["organizationName"].as_str()
                                    {
                                        detail.push_str(&format!(
                                            " · {org} · {}",
                                            if can_control(peer) {
                                                "可控制"
                                            } else {
                                                "仅查看"
                                            }
                                        ));
                                    }
                                    let label_width = (ui.available_width() - 170.0).max(80.0);
                                    ui.allocate_ui_with_layout(
                                        egui::vec2(label_width, 40.0),
                                        Layout::top_down(Align::Min),
                                        |ui| {
                                            let title = ui.add(
                                                egui::Label::new(
                                                    RichText::new(text(peer, "name"))
                                                        .size(15.0)
                                                        .strong(),
                                                )
                                                .truncate()
                                                .sense(egui::Sense::click()),
                                            );
                                            if title.clicked() {
                                                self.row = index;
                                            }
                                            if title.double_clicked()
                                                && (peer["online"] == true || peer["open"] == true)
                                            {
                                                self.open(peer, can_control(peer));
                                            }
                                            ui.add(
                                                egui::Label::new(
                                                    RichText::new(detail).weak().size(12.0),
                                                )
                                                .truncate(),
                                            );
                                        },
                                    );
                                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                        ui.add_enabled_ui(self.pending.is_none(), |ui| {
                                            if peer["open"] == true {
                                                if ui.button("返回会话").clicked() {
                                                    self.open(peer, false);
                                                }
                                            } else if peer["online"] == true {
                                                if ui.button("仅查看").clicked() {
                                                    self.open(peer, false);
                                                }
                                                if can_control(peer) {
                                                    let primary = index == self.row;
                                                    let button = if primary {
                                                        let (text, fill) = if ui.visuals().dark_mode
                                                        {
                                                            (
                                                                Color32::from_rgb(23, 26, 32),
                                                                Color32::from_rgb(122, 167, 255),
                                                            )
                                                        } else {
                                                            (
                                                                Color32::WHITE,
                                                                Color32::from_rgb(37, 99, 235),
                                                            )
                                                        };
                                                        Button::new(
                                                            RichText::new("连接").color(text),
                                                        )
                                                        .fill(fill)
                                                    } else {
                                                        Button::new("连接").frame(false)
                                                    };
                                                    if ui.add(button).clicked() {
                                                        self.open(peer, true);
                                                    }
                                                }
                                            }
                                        });
                                    });
                                },
                            );
                        }
                    });
            },
        );
        ui.separator();
        self.access_row(ui, status);
    }

    fn open(&mut self, peer: &Value, control: bool) {
        self.action("view", json!({ "device": text(peer, "deviceId"), "control": control, "focusOnly": peer["open"] == true }));
    }

    fn access_row(&mut self, ui: &mut Ui, status: &Value) {
        let label = if status.is_null() {
            "正在启动"
        } else if status["accountRequired"] == true || status["configured"] == false {
            "需要登录"
        } else if status["paused"] == true {
            "已暂停接入"
        } else if status["online"] != true {
            "后台正在重连"
        } else if cfg!(target_os = "macos") && !native_recording() {
            "需要屏幕录制权限"
        } else if cfg!(target_os = "macos") && !native_input() {
            "本机仅可查看"
        } else {
            "本机可被控"
        };
        ui.horizontal(|ui| {
            ui.label(label);
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                if status["configured"] == true && status["accountRequired"] != true {
                    let paused = status["paused"] == true;
                    if ui
                        .add_enabled(
                            self.pending.is_none(),
                            Button::new(if paused {
                                "恢复接入"
                            } else {
                                "暂停接入"
                            })
                            .frame(false),
                        )
                        .clicked()
                    {
                        self.action("pause", json!({ "enabled": !paused }));
                    }
                    if cfg!(target_os = "macos")
                        && (!native_recording() || !native_input())
                        && self.page == "devices"
                        && ui.button("检查权限").clicked()
                    {
                        self.switch_page("access");
                    }
                }
            });
        });
    }

    fn settings(&mut self, ui: &mut Ui) {
        let state = self.state.clone();
        let status = &state["status"];
        ui.horizontal_top(|ui| {
            ui.vertical(|ui| {
                ui.set_width(138.0);
                if ui.button("返回设备").clicked() {
                    self.switch_page("devices");
                }
                ui.add_space(12.0);
                for (key, label) in SECTIONS {
                    if ui
                        .selectable_label(
                            self.page == key
                                || (key == "access" && self.page == "connections")
                                || (key == "extensions" && self.page == "browsers"),
                            label,
                        )
                        .clicked()
                    {
                        self.switch_page(key);
                    }
                }
            });
            ui.separator();
            egui::ScrollArea::vertical()
                .auto_shrink([false, false])
                .show(ui, |ui| {
                    ui.add_space(4.0);
                    let heading = SECTIONS.iter().find(|(key, _)| *key == self.page).map_or(
                        if self.page == "browsers" {
                            "浏览器管理"
                        } else {
                            "管理本机连接"
                        },
                        |(_, title)| *title,
                    );
                    ui.label(RichText::new(heading).size(20.0).strong());
                    self.notice(ui);
                    ui.add_space(10.0);
                    match self.page.as_str() {
                        "account" => self.account.draw(ui),
                        "browsers" => self.browsers.draw(ui),
                        "access" => {
                            self.access_row(ui, status);
                            ui.separator();
                            native_permissions(ui);
                            self.setting(ui, status, "files", "允许远程读写文件");
                            self.setting(ui, status, "lockAfterRemote", "远控结束后锁屏");
                            if ui.button("管理本机连接").clicked() {
                                self.switch_page("connections");
                            }
                        }
                        "extensions" => self.extensions(ui, &state),
                        "general" => {
                            self.appearance_row(ui);
                            native_general(ui, &state);
                        }
                        "about" => self.about(ui, status),
                        "connections" => self.connections(ui, status),
                        _ => {}
                    }
                });
        });
    }

    fn setting(&mut self, ui: &mut Ui, status: &Value, key: &str, label: &str) {
        let Some(mut enabled) = status["switches"][key].as_bool() else {
            return;
        };
        ui.separator();
        if ui
            .add_enabled(
                self.pending.is_none(),
                egui::Checkbox::new(&mut enabled, label),
            )
            .changed()
        {
            self.action("switches", json!({ "key": key, "enabled": enabled }));
        }
    }

    fn appearance_row(&mut self, ui: &mut Ui) {
        ui.horizontal_wrapped(|ui| {
            ui.label("外观");
            for (mode, label) in [
                (Appearance::System, "跟随系统"),
                (Appearance::Light, "浅色"),
                (Appearance::Dark, "深色"),
            ] {
                if ui
                    .selectable_label(self.appearance == mode, label)
                    .clicked()
                    && self.appearance != mode
                {
                    match mode.save() {
                        Ok(()) => {
                            self.appearance = mode;
                            self.error = None;
                        }
                        Err(error) => self.error = Some(format!("无法保存外观：{error}")),
                    }
                }
            }
        });
        ui.separator();
    }

    fn extensions(&mut self, ui: &mut Ui, state: &Value) {
        let status = &state["status"];
        self.setting(ui, status, "exec", "允许远程执行本机命令");
        #[cfg(windows)]
        if let Some(allowed) = status["switches"]["secureDesktop"].as_bool() {
            ui.separator();
            let mut enabled = allowed;
            if ui
                .add_enabled(
                    self.pending.is_none(),
                    egui::Checkbox::new(&mut enabled, "允许 AI 操作登录界面和 UAC 提示"),
                )
                .changed()
            {
                if enabled {
                    crate::native_settings::allow_agents_on_secure_desktop();
                } else {
                    self.action(
                        "switches",
                        json!({ "key": "secureDesktop", "enabled": false }),
                    );
                }
            }
        }
        if state["browserAvailable"] == true && ui.button("浏览器管理").clicked() {
            self.switch_page("browsers");
        }
        if state["lab"] != true && status["pet"].is_object() {
            ui.separator();
            ui.label("小糯米桌宠");
            let mut enabled = status["pet"]["enabled"] == true;
            if ui
                .add_enabled(
                    self.pending.is_none(),
                    egui::Checkbox::new(&mut enabled, "显示小糯米"),
                )
                .changed()
            {
                self.action("pet", json!({ "key": "enabled", "enabled": enabled }));
            }
            let assets = &status["pet"]["assets"];
            match assets["state"].as_str() {
                Some("ready") => {
                    if ui.button("删除角色帧").clicked() {
                        self.action("pet", json!({ "key": "remove" }));
                    }
                }
                Some("downloading") => {
                    ui.label(format!(
                        "正在下载角色帧… {}",
                        crate::human(assets["received"].as_f64().unwrap_or(0.0))
                    ));
                }
                _ => {
                    if ui.button("下载角色帧（约 61 MB）").clicked() {
                        self.action("pet", json!({ "key": "download" }));
                    }
                }
            }
        }
    }

    fn about(&mut self, ui: &mut Ui, status: &Value) {
        ui.label(format!("版本 {}", text(status, "version")));
        ui.label(if status["online"] == true {
            "本机后台已连接"
        } else {
            "本机后台未连接"
        });
        ui.horizontal(|ui| {
            if ui.button("活动记录").clicked() {
                self.action("activity", json!({}));
            }
            if ui.button("打开日志文件夹").clicked() {
                self.action("logs", json!({}));
            }
        });
        if let Some(activity) = &self.activity {
            if activity.is_empty() {
                ui.label("暂无活动记录。");
            }
            for item in activity {
                ui.separator();
                ui.label(format!(
                    "{}  {}",
                    text(item, "peerName"),
                    item["event"].as_str().unwrap_or_else(|| text(item, "tool"))
                ));
                ui.label(RichText::new(text(item, "at")).weak());
            }
        }
    }

    fn connections(&mut self, ui: &mut Ui, status: &Value) {
        let empty = |key: &str| status[key].as_array().is_none_or(Vec::is_empty);
        if empty("controllers") && empty("blocked") {
            ui.label("当前没有已连接或临时阻止的主控。");
        }
        for peer in status["controllers"].as_array().into_iter().flatten() {
            ui.label(format!("{} · 已连接", text(peer, "name")));
        }
        if !empty("controllers") {
            if self.confirm_disconnect {
                ui.label("断开当前所有主控，接下来 10 分钟内拒绝这些主控重连。");
                if ui.button("确认断开").clicked() {
                    self.action("disconnect", json!({}));
                    self.confirm_disconnect = false;
                }
                if ui.button("取消").clicked() {
                    self.confirm_disconnect = false;
                }
            } else if ui.button("断开全部主控").clicked() {
                self.confirm_disconnect = true;
            }
        }
        for peer in status["blocked"].as_array().into_iter().flatten() {
            ui.label(format!("{} · 已临时阻止", text(peer, "name")));
        }
        if !empty("blocked") && ui.button("允许提前重连").clicked() {
            self.action("unblock", json!({}));
        }
    }
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or("")
}
fn can_control(peer: &Value) -> bool {
    peer["organizationShare"].is_null()
        || peer["organizationShare"]["permissions"]["mode"] == "control"
}
fn system(peer: &Value) -> &str {
    match text(peer, "platform") {
        "win32" => "Windows",
        "darwin" => "macOS",
        "linux" => "Linux",
        name => name,
    }
}

fn native_recording() -> bool {
    #[cfg(target_os = "macos")]
    {
        crate::native_settings::privacy::screen()
    }
    #[cfg(not(target_os = "macos"))]
    {
        true
    }
}
fn native_input() -> bool {
    #[cfg(target_os = "macos")]
    {
        crate::native_settings::privacy::input()
    }
    #[cfg(not(target_os = "macos"))]
    {
        true
    }
}

fn native_permissions(ui: &mut Ui) {
    #[cfg(target_os = "macos")]
    {
        ui.label(RichText::new("系统权限").weak());
        for (title, allowed, pane) in [
            ("屏幕录制", native_recording(), "Privacy_ScreenCapture"),
            ("辅助功能", native_input(), "Privacy_Accessibility"),
        ] {
            ui.horizontal(|ui| {
                ui.label(title);
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if allowed {
                        ui.label(RichText::new("已允许").weak());
                    } else if ui.button("去授权").clicked() {
                        crate::native_settings::privacy::open(pane);
                    }
                });
            });
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = ui;
}

fn native_general(ui: &mut Ui, state: &Value) {
    #[cfg(target_os = "macos")]
    {
        use crate::native_settings::login_item;
        let mut enabled = login_item::enabled();
        if ui.checkbox(&mut enabled, "登录时自动启动").changed() {
            login_item::set(enabled);
        }
    }
    #[cfg(windows)]
    ui.label(if state["service"] == true {
        "Windows 服务版随系统启动。"
    } else if state["lab"] == true {
        "从开始菜单启动灵栖联调版。"
    } else {
        "由 Windows 管理启动项。"
    });
    #[cfg(not(windows))]
    let _ = state;
    #[cfg(all(not(windows), not(target_os = "macos")))]
    ui.label("由系统管理启动项。");
}

impl ApplicationHandler<Event> for Desktop {
    fn resumed(&mut self, event_loop: &ActiveEventLoop) {
        if self.gfx.is_some() {
            return;
        }
        let ctx = egui::Context::default();
        gfx::install_fonts(&ctx);
        ctx.options_mut(|options| {
            options.theme_preference = self.appearance.egui();
            options.fallback_theme = egui::Theme::Light;
        });
        ctx.all_styles_mut(|style| {
            let dark = style.visuals.dark_mode;
            style.visuals.panel_fill = if dark {
                Color32::from_rgb(23, 26, 32)
            } else {
                Color32::from_rgb(248, 249, 251)
            };
            style.spacing.button_padding = egui::vec2(10.0, 5.0);
            style.visuals.text_cursor.blink = false;
        });
        let attributes = Window::default_attributes()
            .with_title("灵栖远程")
            .with_theme(self.appearance.native())
            .with_inner_size(LogicalSize::new(760.0, 480.0))
            .with_min_inner_size(LogicalSize::new(560.0, 400.0));
        let result = event_loop
            .create_window(attributes)
            .map_err(anyhow::Error::from)
            .and_then(|window| Gfx::new(Arc::new(window), ctx, false));
        match result {
            Ok(gfx) => {
                gfx.window.request_redraw();
                self.gfx = Some(gfx);
                emit(json!({ "type": "ready" }));
            }
            Err(error) => {
                eprintln!("desktop window: {error:#}");
                event_loop.exit();
            }
        }
    }

    fn new_events(&mut self, _: &ActiveEventLoop, cause: StartCause) {
        if matches!(cause, StartCause::ResumeTimeReached { .. }) {
            self.wake_at = None;
            if let Some(gfx) = &self.gfx {
                gfx.window.request_redraw();
            }
        }
    }

    fn about_to_wait(&mut self, event_loop: &ActiveEventLoop) {
        event_loop.set_control_flow(
            self.wake_at
                .map_or(ControlFlow::Wait, ControlFlow::WaitUntil),
        );
    }

    fn window_event(&mut self, event_loop: &ActiveEventLoop, _: WindowId, event: WindowEvent) {
        let Some(gfx) = &mut self.gfx else { return };
        gfx.on_event(&event);
        match event {
            WindowEvent::CloseRequested => event_loop.exit(),
            WindowEvent::Resized(size) => {
                gfx.resize(size.width, size.height);
                gfx.window.request_redraw();
            }
            WindowEvent::Focused(true) | WindowEvent::ThemeChanged(_) => {
                gfx.window.request_redraw()
            }
            WindowEvent::RedrawRequested => {
                let Some(mut gfx) = self.gfx.take() else {
                    return;
                };
                let appearance = self.appearance;
                let repaint = gfx.render(&mut Blank, |ui| self.draw(ui));
                if self.appearance != appearance {
                    gfx.window.set_theme(self.appearance.native());
                    let system = gfx.window.theme().map(|theme| match theme {
                        Theme::Dark => egui::Theme::Dark,
                        Theme::Light => egui::Theme::Light,
                    });
                    gfx.egui.egui_input_mut().system_theme = system;
                    gfx.egui.egui_ctx().set_theme(self.appearance.egui());
                    gfx.window.request_redraw();
                }
                gfx.window.set_title(if self.page == "devices" {
                    "灵栖远程"
                } else {
                    "灵栖远程 · 设置"
                });
                gfx.follow(repaint);
                self.wake_at = repaint
                    .filter(|delay| !delay.is_zero())
                    .and_then(|delay| Instant::now().checked_add(delay));
                self.gfx = Some(gfx);
            }
            _ => {}
        }
    }

    fn user_event(&mut self, event_loop: &ActiveEventLoop, event: Event) {
        match event {
            Event::Line(message) => self.line(message),
            Event::StdinClosed => event_loop.exit(),
            _ => {}
        }
    }
}

#[cfg(test)]
mod theme_tests {
    use super::*;

    #[test]
    fn appearance_follows_system_changes_with_manual_overrides() {
        let ctx = egui::Context::default();
        ctx.options_mut(|options| options.fallback_theme = egui::Theme::Light);
        for (mode, system_theme, expected) in [
            (Appearance::System, None, egui::Theme::Light),
            (Appearance::System, Some(egui::Theme::Dark), egui::Theme::Dark),
            (Appearance::System, Some(egui::Theme::Light), egui::Theme::Light),
            (Appearance::Light, Some(egui::Theme::Dark), egui::Theme::Light),
            (Appearance::Dark, Some(egui::Theme::Light), egui::Theme::Dark),
            (Appearance::System, Some(egui::Theme::Light), egui::Theme::Light),
        ] {
            ctx.set_theme(mode.egui());
            let mut output = ctx.run_ui(egui::RawInput { system_theme, ..Default::default() }, |_| {});
            output.textures_delta.clear();
            assert_eq!(ctx.theme(), expected);
        }
    }
}
