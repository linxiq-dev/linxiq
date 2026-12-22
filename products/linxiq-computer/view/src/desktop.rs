//! The native device list and settings window. The runtime owns permissions and connections.
use crate::gfx::{self, Blank, Gfx};
use crate::panel_style::{self as panel, ActionTone, Icon, Palette};
use crate::stream::emit;
use crate::plugins::Plugins;
use crate::{agents::Agents, assist::Assist, browsers::Browsers, conventions::Conventions, flows::Flows, manage::Manage, proxies::Proxies, services::Services, signin::SignIn, ssh::Ssh, storage::Storage, vault::Vault};
use crate::{read_stdin, winit, Event};
use egui::{Align, Button, Layout, RichText, Ui};
use serde_json::{json, Value};
use std::path::Path;
use std::sync::Arc;
use std::time::Instant;
use winit::application::ApplicationHandler;
use winit::dpi::LogicalSize;
use winit::event::{StartCause, WindowEvent};
use winit::event_loop::{ActiveEventLoop, ControlFlow, EventLoopProxy};
use winit::window::{Theme, Window, WindowId};

const SECTIONS: [(&str, &str, Icon); 18] = [
    ("account", "账户", Icon::Person),
    ("access-center", "权限（网页）", Icon::Shield),
    ("access", "本机接入", Icon::Shield),
    ("plugins", "插件中心", Icon::Plugins),
    ("agents", "Agent 接入", Icon::Agent),
    ("flows", "做法库", Icon::Folder),
    ("browsers", "浏览器管理", Icon::Browser),
    ("proxies", "代理池", Icon::Connect),
    ("add", "添加电脑", Icon::Plus),
    ("clients", "设备与客户端", Icon::Computer),
    ("assist", "远程协助", Icon::Assist),
    ("organizations", "组织", Icon::People),
    ("invites", "邀请注册", Icon::Ticket),
    ("conventions", "账号记事本", Icon::Check),
    ("vault", "保险箱", Icon::Shield),
    ("ssh", "部署公钥", Icon::Connect),
    ("general", "通用", Icon::Settings),
    ("about", "关于与诊断", Icon::Info),
];

fn settings_group(page: &str) -> &'static str {
    match page {
        "account" | "access-center" | "access" => "账户与权限",
        "plugins" | "agents" | "flows" | "browsers" | "proxies" => "工具与自动化",
        "add" | "clients" | "assist" | "organizations" | "invites" => "设备与协作",
        "conventions" | "vault" | "ssh" => "资料与安全",
        _ => "客户端",
    }
}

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
    reveal_settings_page: bool,
    query: String,
    remove_target: Option<String>,
    replace_target: Option<String>,
    replace_request: Option<u64>,
    offline_expanded: bool,
    row: usize,
    serial: u64,
    pending: Option<u64>,
    access_pending: Option<u64>,
    access_result: Option<Result<(), String>>,
    error: Option<String>,
    activity: Option<Vec<Value>>,
    confirm_disconnect: bool,
    /// 立即更新 was asked while somebody operates this computer: asked once more before it interrupts them.
    confirm_update: bool,
    account: SignIn,
    browsers: Browsers,
    proxies: Proxies,
    conventions: Conventions,
    flows: Flows,
    vault: Vault,
    ssh: Ssh,
    add: crate::add::Add,
    services: Services,
    storage: Storage,
    plugins: Plugins,
    agents: Agents,
    /// 设备与客户端、组织、邀请注册 (whichever of them is open).
    manage: Manage,
    assist: Assist,
    /// The 连接协助 card: someone else's device code (or an invite code) and its password.
    assist_code: String,
    assist_password: String,
    /// The 连接协助 popover is open; a connection made closes it.
    connect_open: bool,
    connect_done: bool,
    appearance: Appearance,
    wake_at: Option<Instant>,
}

fn remotely_controlled(state: &Value) -> bool {
    let desktop = &state["status"]["desktop"];
    if desktop["ownerHolds"].as_bool() == Some(true) {
        return false;
    }
    desktop["agentActive"].as_bool() == Some(true)
        || desktop["agentRunning"].as_bool() == Some(true)
        || desktop["heldBy"].is_string()
}

impl Desktop {
    pub fn new(proxy: EventLoopProxy<Event>) -> Self {
        read_stdin(proxy, false);
        Self::model()
    }

    fn model() -> Self {
        Self {
            gfx: None,
            state: Value::Null,
            page: "devices".into(),
            settings_page: "access".into(),
            reveal_settings_page: false,
            query: String::new(),
            remove_target: None,
            replace_target: None,
            replace_request: None,
            offline_expanded: false,
            row: 0,
            serial: 0,
            pending: None,
            access_pending: None,
            access_result: None,
            error: None,
            activity: None,
            confirm_disconnect: false,
            confirm_update: false,
            account: SignIn::new(),
            browsers: Browsers::default(),
            proxies: Proxies::default(),
            conventions: Conventions::default(),
            flows: Flows::default(),
            vault: Vault::default(),
            ssh: Ssh::default(),
            add: Default::default(),
            services: Services::default(),
            storage: Storage::default(),
            plugins: Plugins::default(),
            agents: Agents::default(),
            manage: Manage::new("clients"),
            assist: Assist::default(),
            assist_code: String::new(),
            assist_password: String::new(),
            connect_open: false,
            connect_done: false,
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

    // Mailbox approval can take minutes; it must not block local stop, disconnect or settings actions.
    fn request_replacement(&mut self, device: &str) {
        if self.replace_request.is_some() || self.pending.is_some() {
            return;
        }
        self.serial += 1;
        self.replace_request = Some(self.serial);
        self.error = None;
        emit(json!({ "type": "action", "action": "replace-device", "id": self.serial,
            "device": device, "accessScope": self.state["accessScope"] }));
    }

    fn open_access_center(&mut self) {
        if self.access_pending.is_some() {
            return;
        }
        self.serial += 1;
        self.access_pending = Some(self.serial);
        self.access_result = None;
        emit(json!({ "type": "action", "action": "access-center", "id": self.serial, "accessScope": self.state["accessScope"] }));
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
        if let Some(tab) = ACCOUNT_PAGES.iter().find(|tab| **tab == page) {
            self.manage = Manage::new(tab);
        }
        if page == "browsers" {
            self.browsers = Browsers::default();
        }
        if page == "proxies" {
            self.proxies = Proxies::default();
        }
        if page == "conventions" {
            self.conventions = Conventions::default();
        }
        if page == "flows" {
            self.flows = Flows::default();
        }
        if page == "vault" {
            self.vault = Vault::default();
        }
        // 服务 and 存储 keep their state while the window stays on the home page.
        if page == "workbench" && !matches!(self.page.as_str(), "devices" | "storage") {
            self.services = Services::default();
        }
        if page == "storage" && !matches!(self.page.as_str(), "devices" | "workbench") {
            self.storage = Storage::default();
        }
        if page == "add" {
            self.add = crate::add::Add::default();
        }
        if page == "agents" {
            self.agents = Agents::default();
        }
        if self.page == "plugins" || page == "plugins" {
            // Keep conversation labels and pending message bodies out of inactive pages.
            self.plugins = Plugins::default();
        }
        if page == "assist" {
            self.assist = Assist::default();
        }
        if SECTIONS.iter().any(|(key, _, _)| *key == page) {
            self.settings_page = page.to_owned();
            self.reveal_settings_page = page == "plugins";
        }
        self.page = page.to_owned();
        self.error = None;
        self.access_result = None;
        self.replace_target = None;
        self.confirm_disconnect = false;
        emit(json!({ "type": "page", "tab": page, "page": form }));
        if let Some(gfx) = &self.gfx {
            gfx.window.set_title(if matches!(page, "devices" | "workbench" | "storage") {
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
                    } else if page == "services" {
                        "workbench".to_owned()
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
            Some("state") => {
                if self.page == "plugins" && !self.state.is_null()
                    && ["account", "server", "accountRequired", "configured", "guest"].iter()
                        .any(|key| self.state["status"][*key] != message["status"][*key]) {
                    self.plugins = Plugins::default();
                    emit(json!({ "type": "page", "tab": "plugins" }));
                }
                if self.state["accessScope"] != message["accessScope"] {
                    self.replace_target = None;
                    self.replace_request = None;
                    self.access_pending = None;
                    self.access_result = None;
                }
                self.state = message;
            }
            Some("panel") if message["tab"] == self.page => match self.page.as_str() {
                "account" => self.account.line(message["data"].clone()),
                "browsers" => self.browsers.line(message["data"].clone()),
                "proxies" => self.proxies.line(message["data"].clone()),
                "conventions" => self.conventions.line(message["data"].clone()),
                "flows" => self.flows.line(message["data"].clone()),
                "vault" => self.vault.line(message["data"].clone()),
                "ssh" => self.ssh.line(message["data"].clone()),
                "add" => self.add.line(message["data"].clone()),
                "workbench" => self.services.line(message["data"].clone()),
                "storage" => self.storage.line(message["data"].clone()),
                "plugins" => self.plugins.line(message["data"].clone()),
                "agents" => self.agents.line(message["data"].clone()),
                "clients" | "organizations" | "invites" => self.manage.line(message["data"].clone()),
                "assist" => self.assist.line(message["data"].clone()),
                _ => {}
            },
            Some("result") if self.replace_request.is_some() && message["id"].as_u64() == self.replace_request => {
                self.replace_request = None;
                self.error = message["error"].as_str().map(str::to_owned);
            }
            Some("result") if self.access_pending.is_some() && message["id"].as_u64() == self.access_pending => {
                self.access_pending = None;
                self.access_result = Some(match message["error"].as_str() {
                    Some(error) => Err(error.to_owned()),
                    None => Ok(()),
                });
            }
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
                        Some("assist-connect") => {
                            self.assist_code.clear();
                            self.assist_password.clear();
                            self.connect_done = true;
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
        if remotely_controlled(&self.state) {
            self.remote_mask(ui);
            return;
        }
        if matches!(self.page.as_str(), "devices" | "workbench" | "storage") {
            egui::Frame::new()
                .inner_margin(egui::Margin::symmetric(24, 18))
                .show(ui, |ui| match self.page.as_str() {
                    "workbench" => self.workbench(ui),
                    "storage" => self.storage_page(ui),
                    _ => self.devices(ui),
                });
        } else {
            self.settings(ui);
        }
    }

    /// While another person or an Agent controls this desktop, no settings or actions are shown here.
    fn remote_mask(&self, ui: &mut Ui) {
        let colors = Palette::get(ui);
        ui.painter()
            .rect_filled(ui.ctx().content_rect(), 0.0, colors.canvas);
        ui.add_space((ui.available_height() * 0.30).max(0.0));
        ui.vertical_centered(|ui| {
            egui::Frame::new()
                .fill(colors.sidebar)
                .stroke(egui::Stroke::new(1.0, colors.line))
                .corner_radius(16.0)
                .inner_margin(egui::Margin::symmetric(28, 24))
                .show(ui, |ui| {
                    ui.set_min_width(360.0);
                    ui.set_max_width(420.0);
                    ui.label(
                        RichText::new("这台电脑正在被远程控制")
                            .color(colors.ink)
                            .size(20.0)
                            .strong(),
                    );
                    ui.add_space(8.0);
                    ui.add(
                        egui::Label::new(
                            RichText::new("远程控制期间，插件中心和其他设置暂时隐藏。请由本人在这台电脑上接管或结束远控，再打开设置。")
                                .color(colors.muted)
                                .size(14.0),
                        )
                        .wrap(),
                    );
                });
        });
    }

    /// Whether the home page has 服务 beside 设备: signed in, on a Server with the service workbench.
    fn workbench_available(&self) -> bool {
        signed_in(&self.state["status"]) && self.state["services"] == true
    }

    /// Whether the home page has 存储 beside 设备 and 服务.
    fn storage_available(&self) -> bool {
        signed_in(&self.state["status"]) && self.state["status"]["guest"] != true && self.state["storageAvailable"] == true
    }

    /// Home page top tabs: 设备, optional 服务, and native 存储.
    fn home_tabs(&mut self, ui: &mut Ui, current: &str) {
        let colors = Palette::get(ui);
        let mut tabs: Vec<(&str, &str)> = vec![("devices", "设备")];
        if self.workbench_available() {
            tabs.push(("workbench", "服务"));
        }
        if self.storage_available() {
            tabs.push(("storage", "存储"));
        }
        if tabs.len() == 1 {
            ui.label(RichText::new("我的设备").color(colors.ink).size(24.0).strong());
            return;
        }
        let mut picked = None;
        ui.horizontal(|ui| {
            let compact = ui.ctx().content_rect().width() < 670.0;
            ui.spacing_mut().item_spacing.x = if compact { 12.0 } else { 20.0 };
            for (key, label) in tabs {
                let selected = key == current;
                let ink = if selected { colors.ink } else { colors.muted };
                let response = ui.add(egui::Label::new(RichText::new(label).color(ink).size(if compact { 20.0 } else { 24.0 }).strong()).sense(egui::Sense::click()));
                if selected {
                    let rect = response.rect;
                    ui.painter().line_segment([egui::pos2(rect.left(), rect.bottom() + 3.0), egui::pos2(rect.right(), rect.bottom() + 3.0)],
                        egui::Stroke::new(2.5, colors.accent));
                } else if response.hovered() {
                    ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                }
                if response.clicked() && !selected {
                    picked = Some(key);
                }
                response.widget_info(|| egui::WidgetInfo::selected(egui::Role::Tab, true, selected, label));
            }
        });
        if let Some(key) = picked {
            self.switch_page(key);
        }
    }

    fn plugin_settings(&mut self, ui: &mut Ui, heading: &str) {
        let signed = signed_in(&self.state["status"]) && self.state["status"]["guest"] != true;
        ui.horizontal(|ui| {
            ui.label(RichText::new(heading).color(Palette::get(ui).ink).size(24.0).strong());
            if signed && self.state["plugins"] == true {
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| self.plugins.header(ui));
            }
        });
        self.notice(ui);
        ui.add_space(12.0);
        if self.state.is_null() {
            ui.spinner();
        } else if self.state["plugins"] != true {
            ui.weak("当前客户端未提供插件管理。");
        } else if !signed {
            ui.add_space(45.0);
            ui.vertical_centered(|ui| {
                ui.weak("登录后即可安装和管理这台电脑的插件");
                if panel::action(ui, "登录灵栖", true, true).clicked() {
                    self.switch_page("account");
                }
            });
        } else {
            let status = &self.state["status"];
            if status["paused"] == true {
                ui.colored_label(Palette::get(ui).warning, "这台电脑已暂停接入。请在「本机接入」或托盘恢复后刷新。");
            } else if status["online"] == false {
                ui.colored_label(Palette::get(ui).warning, "这台电脑与灵栖的连接已断开。请检查网络和登录状态，重新连接后刷新。");
            } else if status["desktop"]["ownerHolds"] == true {
                ui.weak("当前由本人接管。若插件操作不可用，请在这台电脑上结束接管后刷新。");
            }
            self.plugins.draw(ui);
        }
    }

    /// 存储 on the home page: disk composition, local storage contribution, other devices, and open folder.
    fn storage_page(&mut self, ui: &mut Ui) {
        if !self.storage_available() && !self.state.is_null() {
            self.switch_page("devices");
            return;
        }
        let busy = self.storage.busy();
        ui.horizontal(|ui| {
            self.home_tabs(ui, "storage");
            ui.with_layout(Layout::right_to_left(Align::Min), |ui| {
                ui.allocate_ui_with_layout(egui::vec2(ui.available_width(), 36.0), Layout::right_to_left(Align::Center), |ui| {
                    if panel::icon_button(ui, Icon::Settings, "设置", false).clicked() {
                        self.switch_page(&self.settings_page.clone());
                    }
                    if panel::link_action(ui, "刷新", ActionTone::Secondary, !busy).clicked() {
                        self.storage.emit_action(json!({ "type": "refresh" }));
                    }
                    if self.storage.can_open() && panel::device_action(ui, Icon::Folder, "打开目录", ActionTone::Secondary, !busy).clicked() {
                        self.storage.emit_action(json!({ "type": "open-folder" }));
                    }
                });
            });
        });
        ui.add_space(14.0);
        egui::ScrollArea::vertical()
            .id_salt("storage")
            .auto_shrink([false, false])
            .show(ui, |ui| self.storage.draw(ui));
    }

    /// 服务 on the home page: the account's services as cards (services.rs).
    fn workbench(&mut self, ui: &mut Ui) {
        if !self.workbench_available() && !self.state.is_null() {
            self.switch_page("devices");
            return;
        }
        ui.horizontal(|ui| {
            self.home_tabs(ui, "workbench");
            ui.with_layout(Layout::right_to_left(Align::Min), |ui| {
                ui.allocate_ui_with_layout(egui::vec2(ui.available_width(), 36.0), Layout::right_to_left(Align::Center), |ui| {
                    if panel::icon_button(ui, Icon::Settings, "设置", false).clicked() {
                        self.switch_page(&self.settings_page.clone());
                    }
                    if self.services.available() && panel::device_action(ui, Icon::Connect, "发布服务", ActionTone::Primary, true).clicked() {
                        self.services.toggle_form();
                    }
                });
            });
        });
        ui.add_space(14.0);
        egui::ScrollArea::vertical()
            .id_salt("workbench")
            .auto_shrink([false, false])
            .show(ui, |ui| self.services.draw(ui));
    }

    fn notice(&self, ui: &mut Ui) {
        if let Some(error) = &self.error {
            ui.colored_label(ui.visuals().error_fg_color, error);
        }
        if self.pending.is_some() {
            ui.label(RichText::new("正在处理…").weak());
        }
        if self.replace_request.is_some() {
            ui.weak("正在用本机替换旧设备…");
        }
        if self.access_pending.is_some() {
            ui.weak("正在打开网页权限中心…");
        }
        match &self.access_result {
            Some(Ok(())) => { ui.weak("请在网页权限中心使用与客户端相同的账号登录。"); }
            Some(Err(error)) => { ui.colored_label(ui.visuals().error_fg_color, error); }
            None => {}
        }
    }

    fn devices(&mut self, ui: &mut Ui) {
        let state = self.state.clone();
        let status = &state["status"];
        let colors = Palette::get(ui);
        let focus_search =
            ui.input_mut(|input| input.consume_key(egui::Modifiers::COMMAND, egui::Key::F));
        let signed_out = status["configured"] == false || status["accountRequired"] == true;
        let guest = status["guest"] == true;
        let assist = status["assist"]["available"] == true && (!signed_out || guest);
        ui.horizontal(|ui| {
            ui.vertical(|ui| {
                self.home_tabs(ui, "devices");
                // This computer's device code, for whoever helps it: a click copies it.
                if let Some(code) = status["assist"]["code"].as_str().filter(|_| assist) {
                    let digits: String = code.chars().filter(char::is_ascii_digit).collect();
                    ui.add_space(-4.0);
                    panel::copy_action(ui, &format!("本机设备码 {code}"), &digits, 13.0, colors.muted);
                }
            });
            // The controls in one row beside the heading, whatever the subtitle under it.
            ui.with_layout(Layout::right_to_left(Align::Min), |ui| {
                ui.allocate_ui_with_layout(egui::vec2(ui.available_width(), 36.0), Layout::right_to_left(Align::Center), |ui| {
                    if panel::icon_button(ui, Icon::Settings, "设置", false).clicked() {
                        self.switch_page(&self.settings_page.clone());
                    }
                    if assist {
                        self.connect_button(ui);
                    }
                    if !signed_out && panel::icon_button(ui, Icon::Plus, "添加电脑", false).clicked() {
                        self.switch_page("add");
                    }
                    self.device_search(ui, focus_search);
                });
            });
        });
        ui.add_space(12.0);
        self.notice(ui);
        let desktop = &status["desktop"];
        let help = &desktop["assistance"];
        let pending = help["phase"] == "pending";
        let local = desktop["ownerHolds"] == true;
        if help.is_object() {
            ui.group(|ui| {
                ui.strong(if pending { "AI 请求协助" } else if help["side"] == "target" { "你已接管这一步" } else { "主控端已接管这一步" });
                ui.label(help["reason"].as_str().unwrap_or(""));
            });
        }
        let active = help.is_object() || desktop["agentActive"] == true || desktop["heldBy"].is_string();
        if (pending || (active && !local)) && panel::action(ui, "接管", true, self.pending.is_none()).clicked() {
            self.action("interrupt", json!({"requestId": help["id"], "revision": help["revision"]}));
        }
        if local && panel::action(ui, "交还给 AI", false, self.pending.is_none()).clicked() {
            let request = if help["side"] == "target" { json!({"requestId":help["id"],"revision":help["revision"]}) } else { json!({"requestId":null}) };
            self.action("handback", request);
        }
        if signed_out {
            // Signed out (or a guest, who can still help and be helped with the device code above).
            ui.add_space(48.0);
            ui.vertical_centered(|ui| {
                ui.label(RichText::new("登录后显示你账号里的设备").color(colors.muted).size(14.0));
                ui.add_space(8.0);
                if panel::action(ui, "登录灵栖", true, true).clicked() {
                    self.switch_page("account");
                }
            });
        } else if let Some(error) = state["listError"].as_str() {
            ui.horizontal(|ui| {
                ui.label(RichText::new(error).weak());
                if panel::action(ui, "重试", false, self.pending.is_none()).clicked() {
                    self.action("refresh", json!({}));
                }
            });
        }

        let query = self.query.trim().to_lowercase();
        // The account's own computers, then those shared with it through an organization, each
        // organization's together.
        let (mut peers, mut shared): (Vec<&Value>, Vec<&Value>) = state["devices"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|peer| text(peer, "name").to_lowercase().contains(&query))
            .partition(|peer| peer["organizationShare"].is_null());
        // Computers this one assists now (someone's device code or invite), apart from the account's own.
        let (assisted, own): (Vec<&Value>, Vec<&Value>) = peers.into_iter().partition(|peer| peer["assist"].is_object());
        peers = own;
        let incoming: Vec<Value> = state["assistIncoming"].as_array().cloned().unwrap_or_default();
        peers.sort_by(|left, right| by_presence(left, right));
        shared.sort_by(|left, right| {
            organization(left)
                .cmp(organization(right))
                .then_with(|| by_presence(left, right))
        });
        let online = peers.partition_point(|peer| is_available(peer));
        let offline_count = peers.len() - online;
        let offline_shown = self.offline_expanded || !query.is_empty();
        let own_shown = if offline_shown { peers.len() } else { online };
        // Rows in the order they are drawn, for the arrow keys.
        let rows: Vec<&Value> = assisted.iter().chain(&peers[..own_shown]).chain(&shared).copied().collect();
        let visible = rows.len();
        self.row = self.row.min(visible.saturating_sub(1));
        if visible > 0 && !ui.ctx().egui_wants_keyboard_input() {
            if ui.input_mut(|input| input.consume_key(egui::Modifiers::NONE, egui::Key::ArrowDown))
            {
                self.row = (self.row + 1).min(visible - 1);
            }
            if ui.input_mut(|input| input.consume_key(egui::Modifiers::NONE, egui::Key::ArrowUp)) {
                self.row = self.row.saturating_sub(1);
            }
            if ui.input_mut(|input| input.consume_key(egui::Modifiers::NONE, egui::Key::Enter)) {
                let peer = rows[self.row];
                if is_available(peer) {
                    if has_desktop(peer) { self.open(peer, can_control(peer)) } else { self.terminal(peer) }
                }
            }
        }
        let list_height = (ui.available_height()
            - if !signed_out && access_problem(status).is_some() { 56.0 } else { 0.0 })
            .max(96.0);
        ui.allocate_ui_with_layout(
            egui::vec2(ui.available_width(), list_height),
            Layout::top_down(Align::Min),
            |ui| {
                ui.set_min_height(list_height);
                egui::ScrollArea::vertical()
                    .auto_shrink([false, false])
                    .max_height(list_height)
                    .show(ui, |ui| {
                        if state.is_null() || state["loading"] == true {
                            ui.horizontal(|ui| {
                                ui.spinner();
                                ui.label(RichText::new("正在读取设备…").weak());
                            });
                        } else if peers.is_empty()
                            && (query.is_empty() || shared.is_empty())
                            && assisted.is_empty()
                            && !signed_out
                            && state["listError"].is_null()
                        {
                            ui.add_space(22.0);
                            ui.label(RichText::new(if query.is_empty() { "还没有其他设备" } else { "没有匹配的设备" }).weak());
                        }
                        ui.spacing_mut().item_spacing.y = 0.0;
                        if !assisted.is_empty() {
                            self.list_title(ui, &format!("临时协助 · {}", assisted.len()));
                            for (index, peer) in assisted.iter().enumerate() {
                                self.device_row(ui, peer, index);
                            }
                            if !peers.is_empty() {
                                self.list_title(ui, &format!("我的设备 · {}", peers.len()));
                            }
                        }
                        let first = assisted.len();
                        for (index, peer) in peers[..online].iter().enumerate() {
                            self.device_row(ui, peer, first + index);
                        }
                        if offline_count > 0 {
                            ui.add_space(10.0);
                            let label = format!("离线设备 · {offline_count}");
                            if query.is_empty() {
                                let icon = if offline_shown {
                                    Icon::ChevronDown
                                } else {
                                    Icon::Chevron
                                };
                                if panel::nav_button(ui, icon, &label, false).clicked() {
                                    self.offline_expanded = !self.offline_expanded;
                                }
                            } else {
                                ui.label(RichText::new(label).weak());
                            }
                            if offline_shown {
                                for (offset, peer) in peers[online..].iter().enumerate() {
                                    self.device_row(ui, peer, first + online + offset);
                                }
                            }
                        }
                        if !shared.is_empty() {
                            self.shared_devices(ui, &shared, first + own_shown);
                        }
                        if !incoming.is_empty() {
                            self.incoming_invites(ui, &incoming);
                        }
                    });
            },
        );
        if !signed_out && access_problem(status).is_some() {
            ui.separator();
            self.access_notice(ui, status);
        }
    }

    /// Only shown when something keeps this computer from being reached: what it is, and where to fix it.
    /// A computer that is online and may be controlled has no bar at the bottom of the device page.
    fn access_notice(&mut self, ui: &mut Ui, status: &Value) {
        let Some(problem) = access_problem(status) else {
            return;
        };
        let colors = Palette::get(ui);
        let (label, color) = match problem {
            "paused" => ("已暂停接入：这台电脑暂时不响应远程连接", colors.warning),
            "reconnecting" => ("连接异常：正在重连灵栖，暂时收不到远程连接", colors.warning),
            "permission-input" => ("本机仅可查看：还缺控制这台电脑的系统权限", colors.warning),
            _ => ("需要屏幕录制权限，别人才能看到这台屏幕", colors.warning),
        };
        ui.allocate_ui_with_layout(
            egui::vec2(ui.available_width(), 40.0),
            Layout::left_to_right(Align::Center),
            |ui| {
                ui.set_min_height(40.0);
                panel::dot(ui, color);
                ui.label(RichText::new(label).color(colors.ink).size(13.0));
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if problem == "paused"
                        && panel::action(ui, "恢复接入", false, self.pending.is_none()).clicked()
                    {
                        self.action("pause", access_toggle(status));
                    }
                    if problem != "paused"
                        && panel::action(ui, "去设置查看", false, true).clicked()
                    {
                        self.settings_page = "access".into();
                        self.switch_page("access");
                    }
                });
            },
        );
    }

    /// Computers other accounts share with this one through an organization, under each organization.
    /// `first` is the first one's place among the rows the arrow keys move through.
    fn shared_devices(&mut self, ui: &mut Ui, shared: &[&Value], first: usize) {
        let colors = Palette::get(ui);
        let mut names: Vec<&str> = shared.iter().map(|peer| organization(peer)).collect();
        names.dedup();
        let title = match names.as_slice() {
            [name] => format!("组织共享 · {name} · {}", shared.len()),
            _ => format!("组织共享 · {}", shared.len()),
        };
        ui.add_space(18.0);
        ui.add(
            egui::Label::new(RichText::new(title).color(colors.ink).size(15.0).strong()).truncate(),
        );
        ui.add_space(6.0);
        let mut current = None;
        for (offset, peer) in shared.iter().enumerate() {
            let name = organization(peer);
            if names.len() > 1 && current != Some(name) {
                let count = shared.iter().filter(|other| organization(other) == name).count();
                if current.is_some() {
                    ui.add_space(10.0);
                }
                ui.add(egui::Label::new(RichText::new(format!("{name} · {count}")).weak().size(12.0)).truncate());
                ui.add_space(4.0);
                current = Some(name);
            }
            self.device_row(ui, peer, first + offset);
        }
    }

    fn device_search(&mut self, ui: &mut Ui, focus: bool) {
        let colors = Palette::get(ui);
        let width = ui.available_width().min(258.0);
        let input = ui.make_persistent_id("device-search-input");
        let focused = focus || ui.memory(|memory| memory.has_focus(input));
        egui::Frame::new()
            .fill(if focused { colors.canvas } else { colors.hover })
            .stroke(egui::Stroke::new(1.0, if focused { colors.accent } else { colors.line }))
            .corner_radius(8.0)
            .inner_margin(egui::Margin::symmetric(9, 3))
            .show(ui, |ui| {
                ui.set_width((width - 20.0).max(120.0));
                ui.with_layout(Layout::left_to_right(Align::Center), |ui| {
                    ui.set_min_height(28.0);
                    let (icon, _) =
                        ui.allocate_exact_size(egui::vec2(17.0, 24.0), egui::Sense::hover());
                    panel::paint_icon(ui, Icon::Search, icon.center(), colors.muted);
                    let clear_width = if self.query.is_empty() { 0.0 } else { 46.0 };
                    let response = ui.add_sized(
                        [(ui.available_width() - clear_width).max(60.0), 28.0],
                        egui::TextEdit::singleline(&mut self.query)
                            .id(input)
                            .frame(egui::Frame::NONE)
                            .align(egui::Align2::LEFT_CENTER)
                            .margin(egui::Margin::symmetric(2, 0))
                            .hint_text("搜索设备"),
                    );
                    if focus {
                        response.request_focus();
                    }
                    if response.changed() {
                        self.row = 0;
                    }
                    if clear_width > 0.0
                        && ui
                            .add(
                                Button::new(RichText::new("清除").weak())
                                    .frame(false)
                                    .small(),
                            )
                            .clicked()
                    {
                        self.query.clear();
                        self.row = 0;
                        response.request_focus();
                    }
                });
            });
    }

    fn device_row(&mut self, ui: &mut Ui, peer: &Value, index: usize) {
        let colors = Palette::get(ui);
        let online = peer["online"] == true;
        let open = peer["open"] == true;
        let selected = index == self.row && is_available(peer);
        let local_platform = match std::env::consts::OS {
            "macos" => "darwin",
            "windows" => "win32",
            other => other,
        };
        let can_replace = peer["canRemove"] == true && peer["platform"] == local_platform
            && matches!(self.state["status"]["deviceContinuity"]["state"].as_str(), Some("bound") | Some("pending"))
            && self.state["status"]["deviceContinuity"]["code"] != "METHOD_NOT_FOUND";
        let width = ui.available_width();
        let bounds = egui::Rect::from_min_size(ui.cursor().min, egui::vec2(width, 57.0));
        if selected || ui.rect_contains_pointer(bounds) {
            ui.painter().rect_filled(bounds, 9.0, colors.hover);
        }
        ui.allocate_ui_with_layout(
            egui::vec2(width, 57.0),
            Layout::left_to_right(Align::Center),
            |ui| {
                ui.set_min_height(57.0);
                ui.add_space(9.0);
                let (icon, _) =
                    ui.allocate_exact_size(egui::vec2(34.0, 34.0), egui::Sense::hover());
                ui.painter().rect_filled(
                    icon,
                    8.0,
                    if selected {
                        colors.selected
                    } else {
                        colors.control
                    },
                );
                panel::paint_icon(
                    ui,
                    if !has_desktop(peer) {
                        Icon::Server
                    } else if peer["platform"] == "darwin" {
                        Icon::Laptop
                    } else {
                        Icon::Computer
                    },
                    icon.center(),
                    if selected {
                        colors.accent
                    } else {
                        colors.muted
                    },
                );
                // Room for the row's buttons: 连接, 仅查看 and 终端, and 结束 for an assistance.
                let buttons = 12.0 + if peer["assist"].is_object() { 105.0 } else { 0.0 }
                    + if has_desktop(peer) { 195.0 } else { 0.0 } + if has_terminal(peer) { 88.0 } else { 0.0 };
                let label_width = (ui.available_width() - buttons).max(90.0);
                ui.allocate_ui_with_layout(
                    egui::vec2(label_width, 39.0),
                    Layout::top_down(Align::Min),
                    |ui| {
                        ui.add_space(3.0);
                        let title = ui.add(
                            egui::Label::new(
                                RichText::new(text(peer, "name"))
                                    .color(if is_available(peer) {
                                        colors.ink
                                    } else {
                                        colors.muted
                                    })
                                    .size(15.0)
                                    .strong(),
                            )
                            .truncate()
                            .sense(egui::Sense::click()),
                        );
                        if title.clicked() {
                            self.row = index;
                        }
                        if title.double_clicked() && is_available(peer) {
                            if has_desktop(peer) { self.open(peer, can_control(peer)) } else { self.terminal(peer) }
                        }
                        ui.add_space(3.0);
                        ui.horizontal(|ui| {
                            ui.spacing_mut().item_spacing.x = 5.0;
                            ui.label(RichText::new(system(peer)).size(12.0).weak());
                            if !has_desktop(peer) {
                                ui.label(RichText::new("· 无桌面").size(12.0).weak());
                            }
                            let (label, color) = if open {
                                ("会话已打开", colors.success)
                            } else if online {
                                ("在线", colors.success)
                            } else if peer["needsUpgrade"] == true {
                                ("待更新", colors.warning)
                            } else {
                                ("离线", colors.muted)
                            };
                            panel::dot(ui, color);
                            ui.label(RichText::new(label).size(12.0).color(color));
                            if peer["assist"].is_object() {
                                let rights = if can_control(peer) { "可控制" } else { "仅查看" };
                                let ends = crate::assist::ends(peer["assist"]["endsAt"].as_u64());
                                ui.add(egui::Label::new(RichText::new(format!("· {rights} · {ends}")).weak().size(12.0)).truncate());
                            } else if peer["organizationShare"].is_object() {
                                // The organization is the section the row is drawn under.
                                let rights = if can_control(peer) {
                                    "· 可控制"
                                } else {
                                    "· 仅查看"
                                };
                                ui.label(RichText::new(rights).weak().size(12.0));
                            } else if peer["physicalDeviceId"].is_string() || !is_available(peer) {
                                let (field, label) = if peer["physicalDeviceId"].is_string() {
                                    ("physicalDeviceId", "设备 ID")
                                } else {
                                    ("deviceId", "注册 ID")
                                };
                                let id = text(peer, field);
                                if let Some(suffix) = id.get(id.len().saturating_sub(8)..) {
                                    ui.add(egui::Label::new(RichText::new(format!("· {label} {suffix}")).weak().size(11.0)).truncate());
                                }
                            }
                        });
                    },
                );
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    ui.add_space(9.0);
                    let enabled = self.pending.is_none();
                    let primary = if selected { ActionTone::Primary } else { ActionTone::Secondary };
                    // An assistance ends from here too (or when its time is up).
                    if peer["assist"].is_object()
                        && panel::device_action(ui, Icon::Close, "结束", ActionTone::Secondary, enabled).clicked()
                    {
                        self.action("assist-end-remote", json!({ "grantId": peer["assist"]["grantId"] }));
                    }
                    if open {
                        if has_terminal(peer) && panel::device_action(ui, Icon::Terminal, "终端", ActionTone::Secondary, enabled).clicked() {
                            self.terminal(peer);
                        }
                        if panel::device_action(ui, Icon::Computer, "返回会话", primary, enabled).clicked() {
                            self.open(peer, false);
                        }
                    } else if online {
                        // A computer without a screen has its terminal, and nothing to watch.
                        let desktop = has_desktop(peer);
                        if has_terminal(peer)
                            && panel::device_action(ui, Icon::Terminal, "终端", if desktop { ActionTone::Secondary } else { primary }, enabled).clicked()
                        {
                            self.terminal(peer);
                        }
                        let tone = if can_control(peer) { ActionTone::Secondary } else { primary };
                        if desktop && panel::device_action(ui, Icon::Eye, "仅查看", tone, enabled).clicked() {
                            self.open(peer, false);
                        }
                        if desktop && can_control(peer)
                            && panel::device_action(ui, Icon::Connect, "连接", primary, enabled).clicked()
                        {
                            self.open(peer, true);
                        }
                    } else if peer["canRemove"] == true {
                        let device = text(peer, "deviceId");
                        if self.remove_target.as_deref() == Some(device) {
                            let cancel = panel::device_action(ui, Icon::Close, "取消", ActionTone::Secondary, enabled);
                            let confirm = panel::device_action(ui, Icon::Trash, "确认删除", ActionTone::Destructive, enabled)
                                .on_hover_text("删除离线注册后，设备需要重新登录才能加入。");
                            if cancel.clicked() {
                                self.remove_target = None;
                            } else if confirm.clicked() {
                                self.remove_target = None;
                                self.action("remove-device", json!({ "device": device }));
                            }
                        } else {
                            if panel::device_action(ui, Icon::Trash, "删除", ActionTone::Destructive, enabled).clicked() {
                                self.remove_target = Some(device.to_owned());
                                self.replace_target = None;
                            }
                            if can_replace && panel::device_action(ui, Icon::Connect, "替换为本机", ActionTone::Secondary, enabled && self.replace_request.is_none()).clicked() {
                                self.remove_target = None;
                                self.replace_target = Some(device.to_owned());
                            }
                        }
                    }
                });
            },
        );
        if can_replace && self.replace_target.as_deref() == peer["deviceId"].as_str() {
            ui.indent(("replace-device", text(peer, "deviceId")), |ui| {
                ui.label("替换后，本机将接替这条设备记录，旧设备会退出登录。");
                ui.horizontal_wrapped(|ui| {
                    let enabled = self.replace_request.is_none() && self.pending.is_none();
                    if panel::device_action(ui, Icon::Connect, "确认替换", ActionTone::Primary, enabled).clicked() {
                        self.replace_target = None;
                        self.request_replacement(text(peer, "deviceId"));
                    }
                    if panel::device_action(ui, Icon::Close, "取消", ActionTone::Secondary, true).clicked() {
                        self.replace_target = None;
                    }
                });
            });
        }
        ui.separator();
    }

    /// 连接协助, beside the search: someone else's device code and temporary password, or the one-time code they sent,
    /// in a small popover. The password field shows only for a device code (digits); a one-time code needs none.
    fn connect_button(&mut self, ui: &mut Ui) {
        let button = panel::icon_button(ui, Icon::Assist, "连接协助", self.connect_open);
        let popup = egui::Popup::from_toggle_button_response(&button)
            .close_behavior(egui::PopupCloseBehavior::CloseOnClickOutside)
            .align(egui::RectAlign::BOTTOM_END)
            .gap(6.0);
        let id = popup.get_id();
        if std::mem::take(&mut self.connect_done) { egui::Popup::close_id(ui.ctx(), id) }
        let opened = !egui::Popup::is_id_open(ui.ctx(), id);
        popup.show(|ui| {
            let colors = Palette::get(ui);
            let pending = self.pending.is_some();
            ui.set_width(268.0);
            ui.spacing_mut().item_spacing.y = 8.0;
            ui.label(RichText::new("连接协助").color(colors.ink).size(14.0).strong());
            let digits: String = self.assist_code.chars().filter(char::is_ascii_digit).collect();
            let by_code = digits.len() == self.assist_code.chars().filter(|c| !c.is_whitespace()).count();
            let code = panel::field(ui, &mut self.assist_code, "设备码或协助码", 268.0, false, !pending);
            if opened { code.request_focus() }
            let mut enter = code.lost_focus() && ui.input(|input| input.key_pressed(egui::Key::Enter));
            if by_code {
                let password = panel::field(ui, &mut self.assist_password, "临时密码", 268.0, false, !pending);
                enter |= password.lost_focus() && ui.input(|input| input.key_pressed(egui::Key::Enter));
            }
            let ready = !self.assist_code.trim().is_empty() && (!by_code || self.assist_password.trim().len() == 6);
            ui.horizontal(|ui| {
                if (panel::device_action(ui, Icon::Connect, "连接", ActionTone::Primary, ready && !pending).clicked() || enter) && ready && !pending {
                    self.action("assist-connect", json!({ "code": self.assist_code.trim(), "password": if by_code { self.assist_password.trim() } else { "" } }));
                }
                if pending {
                    ui.spinner();
                    ui.label(RichText::new("正在连接…").weak().size(12.0));
                }
            });
        });
        self.connect_open = egui::Popup::is_id_open(ui.ctx(), id);
    }

    /// Invites someone made for this account: taken from here, once.
    fn incoming_invites(&mut self, ui: &mut Ui, invites: &[Value]) {
        let colors = Palette::get(ui);
        self.list_title(ui, &format!("别人发给你的协助 · {}", invites.len()));
        for invite in invites {
            line(ui, 52.0, |ui| {
                ui.add_space(9.0);
                panel::tile(ui, Icon::Ticket, false);
                ui.vertical(|ui| {
                    ui.label(RichText::new(text(invite, "hostName")).color(colors.ink).size(15.0).strong());
                    let from = invite["from"].as_str().unwrap_or("未登录的灵栖用户");
                    ui.label(RichText::new(format!("{from} 邀请你协助 · {} · 最长 {} 分钟", crate::manage::rights(&invite["permissions"]),
                        invite["sessionMinutes"].as_u64().unwrap_or(120))).weak().size(12.0));
                });
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    ui.add_space(9.0);
                    let online = invite["online"] == true;
                    if panel::device_action(ui, Icon::Connect, if online { "连接" } else { "对方不在线" }, ActionTone::Primary, online && self.pending.is_none()).clicked() {
                        self.action("assist-connect", json!({ "inviteId": invite["inviteId"], "control": invite["permissions"]["mode"] == "control" }));
                    }
                });
            });
            ui.separator();
        }
    }

    fn list_title(&self, ui: &mut Ui, title: &str) {
        let colors = Palette::get(ui);
        ui.add_space(14.0);
        ui.add(egui::Label::new(RichText::new(title).color(colors.ink).size(15.0).strong()).truncate());
        ui.add_space(6.0);
    }

    fn open(&mut self, peer: &Value, control: bool) {
        self.action("view", json!({ "device": text(peer, "deviceId"), "control": control, "focusOnly": peer["open"] == true }));
    }

    /// A terminal on it, in a window of its own (terminal/window.js).
    fn terminal(&mut self, peer: &Value) {
        self.action("terminal", json!({ "device": text(peer, "deviceId") }));
    }

    fn access_row(&mut self, ui: &mut Ui, status: &Value) {
        let colors = Palette::get(ui);
        let missing_permission =
            cfg!(target_os = "macos") && (!native_recording() || !native_input());
        let (label, color) = if status.is_null() {
            ("正在启动", colors.muted)
        } else if status["guest"] == true && status["online"] == true {
            ("未登录 · 可用设备码被协助", colors.success)
        } else if status["accountRequired"] == true || status["configured"] == false {
            ("需要登录", colors.warning)
        } else if status["paused"] == true {
            ("已暂停接入", colors.warning)
        } else if status["online"] != true {
            ("正在重连", colors.warning)
        } else if missing_permission {
            (
                if native_recording() {
                    "本机仅可查看"
                } else {
                    "需要屏幕录制权限"
                },
                colors.warning,
            )
        } else {
            ("本机可被控", colors.success)
        };
        ui.allocate_ui_with_layout(
            egui::vec2(ui.available_width(), 40.0),
            Layout::left_to_right(Align::Center),
            |ui| {
                ui.set_min_height(40.0);
                panel::dot(ui, color);
                ui.label(RichText::new(label).color(colors.ink).size(13.0));
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if status["configured"] == true && status["accountRequired"] != true {
                        let paused = status["paused"] == true;
                        let enabled = self.pending.is_none();
                        if panel::action(
                            ui,
                            if paused {
                                "恢复接入"
                            } else {
                                "暂停接入"
                            },
                            false,
                            enabled,
                        )
                        .clicked()
                        {
                            self.action("pause", access_toggle(status));
                        }
                        if missing_permission
                            && panel::action(ui, "检查权限", false, true).clicked()
                        {
                            self.settings_page = "access".into();
                            self.switch_page("access");
                        }
                    }
                });
            },
        );
    }

    fn settings(&mut self, ui: &mut Ui) {
        let state = self.state.clone();
        let status = &state["status"];
        let colors = Palette::get(ui);
        let area = ui.available_rect_before_wrap();
        let width = if area.width() <= 650.0 { 146.0 } else { 174.0 };
        let divider = area.left() + width;
        let sidebar = egui::Rect::from_min_max(area.min, egui::pos2(divider, area.bottom()));
        let content = egui::Rect::from_min_max(egui::pos2(divider + 1.0, area.top()), area.max);
        ui.painter().rect_filled(sidebar, 0.0, colors.sidebar);
        ui.painter()
            .vline(divider, area.y_range(), egui::Stroke::new(1.0, colors.line));
        let mut rail = ui.new_child(
            egui::UiBuilder::new()
                .id_salt("settings_navigation")
                .max_rect(sidebar.shrink2(egui::vec2(11.0, 17.0)))
                .layout(Layout::top_down(Align::Min)),
        );
        rail.set_clip_rect(sidebar);
        // The pages scroll when the window is shorter than their list (a small screen, a large scale).
        let mut picked: Option<&'static str> = None;
        let page = self.page.clone();
        egui::ScrollArea::vertical()
            .id_salt("settings_navigation_scroll")
            .auto_shrink([false, false])
            .show(&mut rail, |rail| {
                rail.spacing_mut().item_spacing.y = 3.0;
                if panel::nav_button(rail, Icon::Back, "返回设备", false).clicked() {
                    picked = Some("devices");
                }
                let mut group = "";
                for (key, label, icon) in SECTIONS {
                    if key == "plugins" && state["plugins"] != true {
                        continue;
                    }
                    if key == "browsers" && state["browserAvailable"] != true {
                        continue;
                    }
                    if key == "proxies" && state["proxiesAvailable"] != true {
                        continue;
                    }
                    if (ACCOUNT_PAGES.contains(&key) || key == "conventions" || key == "flows" || key == "vault" || key == "ssh" || key == "add" || key == "access-center") && !signed_in(status) {
                        continue;
                    }
                    // A Server with open signup has no signup invites (organization invites are under 组织).
                    if key == "invites" && state["invites"] == false {
                        continue;
                    }
                    let heading = settings_group(key);
                    if heading != group {
                        group = heading;
                        rail.add_space(8.0);
                        rail.label(RichText::new(group).size(12.0).strong().color(colors.muted));
                    }
                    let selected = page == key || (key == "access" && page == "connections");
                    let response = panel::nav_button(rail, icon, label, selected);
                    if selected && self.reveal_settings_page {
                        // A shortcut can open the center while the rail is scrolled
                        // to the bottom. Don't move other buttons under the pointer.
                        response.scroll_to_me_animation(None, egui::style::ScrollAnimation::none());
                        self.reveal_settings_page = false;
                    }
                    if response.clicked() {
                        picked = Some(key);
                    }
                }
            });
        if let Some(key) = picked {
            if key == "access-center" {
                self.open_access_center();
            } else {
                self.switch_page(key);
            }
        }

        // Each content pane needs its own vertical layout even though the sidebar sits beside it.
        let mut body = ui.new_child(
            egui::UiBuilder::new()
                .id_salt("settings_content")
                .max_rect(content.shrink2(egui::vec2(24.0, 20.0)))
                .layout(Layout::top_down(Align::Min)),
        );
        body.set_clip_rect(content);
        let heading = SECTIONS
            .iter()
            .find(|(key, _, _)| *key == self.page)
            .map_or("管理本机连接", |(_, title, _)| *title);
        // Plugins owns the scroll area below its controls. Keep the settings rail
        // and the section's actions visible when scrolling the list of sessions.
        if self.page == "plugins" {
            self.plugin_settings(&mut body, heading);
            return;
        }
        body.label(RichText::new(heading).color(colors.ink).size(24.0).strong());
        self.notice(&mut body);
        body.add_space(14.0);
        egui::ScrollArea::vertical()
            .id_salt(&self.page)
            .auto_shrink([false, false])
            .show(&mut body, |ui| match self.page.as_str() {
                "account" => {
                    self.account.draw(ui);
                    if signed_in(status) && state["invites"] != false {
                        ui.add_space(18.0);
                        ui.separator();
                        setting_row(ui, "邀请别人注册灵栖", |ui| {
                            if panel::icon_button(ui, Icon::Chevron, "邀请注册", false).clicked() {
                                self.switch_page("invites");
                            }
                        });
                    }
                }
                "clients" | "organizations" | "invites" => {
                    self.manage.draw(ui);
                    if let Some(page) = self.manage.goto.take() { self.switch_page(page) }
                }
                "assist" => self.assist.draw(ui),
                "browsers" => self.browsers.draw(ui),
                "proxies" => self.proxies.draw(ui),
                "conventions" => self.conventions.draw(ui),
                "flows" => self.flows.draw(ui),
                "vault" => self.vault.draw(ui),
                "ssh" => self.ssh.draw(ui),
                "add" => {
                    ui.label("把另一台电脑加入你的账号。要管理这台电脑的远程连接，请打开「本机接入」。");
                    if let Some(device) = self.add.draw(ui) { self.action("terminal", json!({ "device": device })) }
                }
                "agents" => self.agents.draw(ui),
                "access" => {
                    self.access_row(ui, status);
                    ui.separator();
                    native_permissions(ui);
                    self.tool_access_setting(ui, status, "files", "允许远程读写文件");
                    self.tool_access_setting(ui, status, "exec", "允许终端");
                    ui.label("管理谁能连接和操作这台电脑。暂停或恢复接入也可以用托盘菜单。");
                    ui.weak("设置保存后立即生效。远控期间不能修改。");
                    self.setting(ui, status, "lockAfterRemote", "远控结束后锁屏");
                    #[cfg(windows)]
                    self.secure_desktop_setting(ui, status);
                    setting_row(ui, "管理本机连接", |ui| {
                        if panel::icon_button(ui, Icon::Chevron, "管理本机连接", false).clicked()
                        {
                            self.switch_page("connections");
                        }
                    });
                }
                "general" => {
                    self.appearance_row(ui);
                    self.hud_settings(ui, status);
                    native_general(ui, &state);
                    self.pet_settings(ui, &state);
                }
                "about" => self.about(ui, status),
                "connections" => self.connections(ui, status),
                _ => {}
            });
    }

    fn tool_access_setting(&mut self, ui: &mut Ui, status: &Value, key: &str, label: &str) {
        let Some(enabled) = status["switches"][key].as_bool() else { return };
        setting_row(ui, label, |ui| {
            if panel::toggle(ui, enabled, self.pending.is_none(), label).clicked() {
                self.action("switches", json!({ "key": key, "enabled": !enabled, "accessScope": self.state["accessScope"] }));
            }
        });
    }

    fn setting(&mut self, ui: &mut Ui, status: &Value, key: &str, label: &str) {
        let Some(enabled) = status["switches"][key].as_bool() else {
            return;
        };
        setting_row(ui, label, |ui| {
            if panel::toggle(ui, enabled, self.pending.is_none(), label).clicked() {
                self.action("switches", json!({ "key": key, "enabled": !enabled }));
            }
        });
    }

    fn appearance_row(&mut self, ui: &mut Ui) {
        let modes = [Appearance::System, Appearance::Light, Appearance::Dark];
        let current = modes.iter().position(|mode| *mode == self.appearance).unwrap_or(0);
        let mut chosen = None;
        setting_row(ui, "外观", |ui| chosen = segmented(ui, &["跟随系统", "浅色", "深色"], current, true));
        if let Some(index) = chosen {
            match modes[index].save() {
                Ok(()) => {
                    self.appearance = modes[index];
                    self.error = None;
                }
                Err(error) => self.error = Some(format!("无法保存外观：{error}")),
            }
        }
    }

    /// What the tray draws on this computer's screen: whether its dot turns while a step runs, and which Agents
    /// the person told to draw nothing here any more (only where there are some).
    fn hud_settings(&mut self, ui: &mut Ui, status: &Value) {
        let hud = &status["hud"];
        if !hud.is_object() { return }
        let motion = hud["motion"] == true;
        let enabled = self.pending.is_none();
        setting_row(ui, "提示动效", |ui| {
            if panel::toggle(ui, motion, enabled, "提示动效").clicked() {
                self.action("hud", json!({ "motion": !motion }));
            }
        });
        for agent in status["canvas"]["refused"].as_array().into_iter().flatten() {
            let (Some(owner), Some(name)) = (agent["owner"].as_str(), agent["name"].as_str()) else { continue };
            setting_row(ui, &format!("不让 {name} 在屏幕上画"), |ui| {
                if panel::link_action(ui, "放开", ActionTone::Secondary, enabled).clicked() { self.action("canvas", json!({ "owner": owner })) }
            });
        }
    }

    #[cfg(windows)]
    fn secure_desktop_setting(&mut self, ui: &mut Ui, status: &Value) {
        if let Some(enabled) = status["switches"]["secureDesktop"].as_bool() {
            let label = "允许 AI 操作登录界面和 UAC 提示";
            setting_row(ui, label, |ui| {
                if panel::toggle(ui, enabled, self.pending.is_none(), label).clicked() {
                    if enabled {
                        self.action(
                            "switches",
                            json!({ "key": "secureDesktop", "enabled": false }),
                        );
                    } else {
                        crate::native_settings::allow_agents_on_secure_desktop();
                    }
                }
            });
        }
    }

    fn pet_settings(&mut self, ui: &mut Ui, state: &Value) {
        let status = &state["status"];
        if state["lab"] != true && status["pet"].is_object() {
            let enabled = status["pet"]["enabled"] == true;
            setting_row(ui, "小糯米桌宠", |ui| {
                if panel::toggle(ui, enabled, self.pending.is_none(), "显示小糯米").clicked() {
                    self.action("pet", json!({ "key": "enabled", "enabled": !enabled }));
                }
            });
            let assets = &status["pet"]["assets"];
            setting_row(ui, "桌宠资源", |ui| match assets["state"].as_str() {
                Some("ready") => {
                    if panel::action(ui, "删除角色帧", false, self.pending.is_none()).clicked()
                    {
                        self.action("pet", json!({ "key": "remove" }));
                    }
                }
                Some("downloading") => {
                    ui.label(
                        RichText::new(format!(
                            "正在下载… {}",
                            crate::human(assets["received"].as_f64().unwrap_or(0.0))
                        ))
                        .weak(),
                    );
                }
                _ => {
                    if panel::action(ui, "下载（约 61 MB）", false, self.pending.is_none())
                        .clicked()
                    {
                        self.action("pet", json!({ "key": "download" }));
                    }
                }
            });
        }
    }

    fn about(&mut self, ui: &mut Ui, status: &Value) {
        setting_row(ui, "版本", |ui| {
            ui.label(RichText::new(text(status, "version")).weak());
        });
        self.update_row(ui, status);
        setting_row(ui, "活动记录", |ui| {
            if panel::action(ui, "查看", false, self.pending.is_none()).clicked() {
                self.action("activity", json!({}));
            }
        });
        setting_row(ui, "日志文件夹", |ui| {
            if panel::action(ui, "打开", false, self.pending.is_none()).clicked() {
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

    /// 软件更新: what linxiq knows of a newer version (update.js), and the person's own check and install.
    fn update_row(&mut self, ui: &mut Ui, status: &Value) {
        let update = &status["update"];
        if self.state["lab"] == true || !update.is_object() {
            return;
        }
        let shown = UpdateView::of(update);
        if update["state"] != "waiting" {
            self.confirm_update = false;
        }
        let confirming = self.confirm_update;
        let enabled = self.pending.is_none();
        let note = if confirming { Some("现在更新会中断正在进行的远程操作和 Agent 任务。") } else { shown.note.as_deref() };
        let mut asked = None;
        setting_row_noted(ui, "软件更新", note, |ui| {
            if confirming {
                // Where 立即更新 was is the way out: a second click there interrupts nobody.
                if panel::action(ui, "再等等", false, enabled).clicked() {
                    asked = Some("wait");
                }
                if panel::action(ui, "仍然更新", true, enabled).clicked() {
                    asked = Some("interrupt");
                }
                return;
            }
            if let Some((label, key)) = shown.button {
                let clicked = if key == "look" {
                    let title = RichText::new(label).color(Palette::get(ui).accent);
                    ui.add_enabled(enabled, Button::new(title).frame(false).min_size(egui::vec2(66.0, 32.0))).clicked()
                } else {
                    panel::action(ui, label, true, enabled).clicked()
                };
                if clicked {
                    asked = Some(key);
                }
            }
            let line = ui.add(egui::Label::new(RichText::new(&shown.line).weak()).truncate());
            if let Some(detail) = &shown.detail {
                line.on_hover_text(detail);
            }
        });
        match asked {
            Some("confirm") => self.confirm_update = true,
            Some("wait") => self.confirm_update = false,
            Some(key) => {
                self.confirm_update = false;
                self.action("update", json!({ "key": key }));
            }
            None => {}
        }
    }

    fn connections(&mut self, ui: &mut Ui, status: &Value) {
        let empty = |key: &str| status[key].as_array().is_none_or(Vec::is_empty);
        if empty("controllers") && empty("blocked") {
            ui.label(RichText::new("暂无连接").weak());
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

/// What 软件更新 says of the updater's state (update.js), and the button that goes with it.
#[derive(Debug, PartialEq)]
struct UpdateView {
    line: String,
    /// Its label and what it asks for: look, now, or confirm (then interrupt).
    button: Option<(&'static str, &'static str)>,
    note: Option<String>,
    detail: Option<String>,
}

impl UpdateView {
    fn of(update: &Value) -> Self {
        let version = text(update, "version");
        let look = Some(("检查更新", "look"));
        let view = |line: String, button, note: Option<&str>| Self { line, button, note: note.map(str::to_owned), detail: None };
        match text(update, "state") {
            "checking" => view("正在检查…".into(), None, None),
            "current" => view("已是最新版本".into(), look, None),
            "available" => view(format!("有新版本 {version}"), Some(("立即更新", "now")), None),
            "downloading" => {
                let share = match (update["received"].as_f64(), update["total"].as_f64()) {
                    (Some(received), Some(total)) if total > 0.0 => format!("  {}%", (received / total * 100.0).min(100.0) as u32),
                    _ => String::new(),
                };
                view(format!("正在下载 {version}{share}"), None, None)
            }
            "preparing" => view(format!("正在核对 {version}"), None, None),
            "waiting" => view(format!("{version} 已下载好"), Some(("立即更新", "confirm")), Some("现在有人在远程操作，或有 Agent 在干活。等没人用时会自动安装。")),
            "installing" | "restarting" => view(format!("正在安装 {version}"), None, Some("灵栖会关闭，装好后自动重新打开。")),
            "managed" => view("由系统服务定时更新".into(), None, None),
            "unsupported" => Self { detail: update["reason"].as_str().map(str::to_owned), ..view("这里不能自动更新".into(), None, Some("请到首页下载新版本安装。")) },
            "error" => {
                // What went wrong is told where it is in words for the person; the rest is there on hovering.
                let error = text(update, "error");
                let told = error.chars().any(|letter| ('\u{4e00}'..='\u{9fff}').contains(&letter));
                let unreachable = ["fetch failed", "HTTP ", "timeout", "aborted", "terminated"].iter().any(|word| error.contains(word));
                let note = if told { error } else if unreachable { "连不上更新服务器，请稍后再试。" } else { "新版本没有通过检查或没能装上，还是原来的版本。详细原因在日志里。" };
                Self { detail: Some(error.to_owned()), ..view("没有成功".into(), Some(("重试", "look")), Some(note)) }
            }
            _ => view(String::new(), look, None),
        }
    }
}

/// The pages of the account (account-manage.js): only while this computer is signed in.
const ACCOUNT_PAGES: [&str; 3] = ["clients", "organizations", "invites"];
fn signed_in(status: &Value) -> bool {
    status["configured"] == true && status["accountRequired"] != true
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or("")
}
fn is_available(peer: &Value) -> bool {
    peer["online"] == true || peer["open"] == true
}
fn organization(peer: &Value) -> &str {
    peer["organizationShare"]["organizationName"].as_str().unwrap_or("组织")
}
/// Reachable computers first, then the most recently opened, then by name.
fn by_presence(left: &Value, right: &Value) -> std::cmp::Ordering {
    let time = |peer: &Value| peer["recent"]["at"].as_u64().unwrap_or(0);
    is_available(right)
        .cmp(&is_available(left))
        .then_with(|| time(right).cmp(&time(left)))
        .then_with(|| text(left, "name").to_lowercase().cmp(&text(right, "name").to_lowercase()))
}

/// Whether there is a screen to see there; a runtime that does not say is one from before 0.10.23-rc.51.
fn has_desktop(peer: &Value) -> bool {
    peer["desktop"].as_bool().unwrap_or(peer["platform"] != "linux")
}
/// A terminal there: on the account's own computers, where the share gives one, and on a computer one helps: the person
/// there allows it when it is opened, if the code did not.
fn has_terminal(peer: &Value) -> bool {
    let given = |by: &str| peer[by].is_null() || peer[by]["permissions"]["commands"] == true;
    (given("assist") || peer["assist"]["permissions"]["mode"] == "control") && given("organizationShare")
}
fn can_control(peer: &Value) -> bool {
    if peer["assist"].is_object() {
        return peer["assist"]["permissions"]["mode"] == "control";
    }
    peer["organizationShare"].is_null()
        || peer["organizationShare"]["permissions"]["mode"] == "control"
}
/// A row of `height`, its contents centered on one line.
fn line<R>(ui: &mut Ui, height: f32, add: impl FnOnce(&mut Ui) -> R) -> R {
    crate::manage::line(ui, height, add)
}
fn system(peer: &Value) -> &str {
    match text(peer, "platform") {
        "win32" => "Windows",
        "darwin" => "macOS",
        "linux" => "Linux",
        name => name,
    }
}

/** What keeps this computer from being reached, if anything: shown as a notice with a way to fix it. */
// desktop-window.js forwards 'enabled' to the runtime as the paused flag.
fn access_toggle(status: &Value) -> Value {
    json!({ "enabled": status["paused"] != true })
}

fn access_problem(status: &Value) -> Option<&'static str> {
    if status.is_null() {
        return None;
    }
    if status["accountRequired"] == true || status["configured"] == false || status["guest"] == true {
        return None;
    }
    if status["paused"] == true {
        return Some("paused");
    }
    if status["online"] == false {
        return Some("reconnecting");
    }
    if cfg!(target_os = "macos") && (!native_recording() || !native_input()) {
        return Some(if native_recording() { "permission-input" } else { "permission-recording" });
    }
    None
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

/// A segmented choice (外观, 被控提示): the options side by side on a tray, the chosen one lit. Some(index) when another
/// is clicked. The tray is a box of its own (its width from the labels, 33 high), so a setting row centres it.
pub(crate) fn segmented(ui: &mut Ui, options: &[&str], selected: usize, enabled: bool) -> Option<usize> {
    let colors = Palette::get(ui);
    let font = egui::TextStyle::Button.resolve(ui.style());
    let pad = ui.spacing().button_padding.x;
    let widths: Vec<f32> = options.iter()
        .map(|label| (ui.painter().layout_no_wrap((*label).to_owned(), font.clone(), colors.ink).size().x + 2.0 * pad + 2.0).max(56.0).ceil())
        .collect();
    let width = widths.iter().sum::<f32>() + 3.0 * options.len().saturating_sub(1) as f32 + 6.0;
    let mut chosen = None;
    ui.allocate_ui_with_layout(egui::vec2(width, 33.0), Layout::left_to_right(Align::Center), |ui| {
        ui.set_min_size(egui::vec2(width, 33.0));
        ui.painter().rect_filled(ui.max_rect(), 9.0, colors.control);
        ui.spacing_mut().item_spacing.x = 3.0;
        ui.add_space(3.0);
        ui.add_enabled_ui(enabled, |ui| {
            ui.spacing_mut().item_spacing.x = 3.0;
            for (index, label) in options.iter().enumerate() {
                let on = index == selected;
                let caption = RichText::new(*label).color(if on { colors.accent } else { colors.muted });
                let button = Button::new(caption)
                    .min_size(egui::vec2(widths[index], 27.0))
                    .corner_radius(7.0)
                    .stroke(egui::Stroke::NONE)
                    .fill(if on { colors.canvas } else { colors.control });
                if ui.add(button).clicked() && !on {
                    chosen = Some(index);
                }
            }
        });
    });
    chosen
}

fn setting_row(ui: &mut Ui, label: &str, trailing: impl FnOnce(&mut Ui)) {
    setting_row_noted(ui, label, None, trailing)
}

/// A setting with a line about it below, inside its own row.
fn setting_row_noted(ui: &mut Ui, label: &str, note: Option<&str>, trailing: impl FnOnce(&mut Ui)) {
    let row = ui.allocate_ui_with_layout(
        egui::vec2(ui.available_width(), 48.0),
        Layout::left_to_right(Align::Center),
        |ui| {
            ui.set_min_height(48.0);
            let reserve = (ui.available_width() * 0.44).max(90.0);
            ui.allocate_ui_with_layout(
                egui::vec2(reserve, 30.0),
                Layout::left_to_right(Align::Center),
                |ui| {
                    ui.set_min_width(reserve);
                    ui.add(egui::Label::new(label).truncate())
                        .on_hover_text(label);
                },
            );
            ui.with_layout(Layout::right_to_left(Align::Center), trailing);
        },
    );
    let bounds = row.response.rect;
    let mut bottom = bounds.bottom();
    if let Some(note) = note {
        bottom = ui.add(egui::Label::new(RichText::new(note).weak().size(12.5)).wrap()).rect.bottom() + 10.0;
        ui.add_space(10.0);
    }
    ui.painter().hline(
        bounds.x_range(),
        bottom,
        egui::Stroke::new(1.0, Palette::get(ui).line),
    );
}

fn native_permissions(ui: &mut Ui) {
    #[cfg(target_os = "macos")]
    {
        ui.add_space(8.0);
        ui.label(RichText::new("系统权限").weak().size(12.0).strong());
        for (title, allowed, pane) in [
            ("屏幕录制", native_recording(), "Privacy_ScreenCapture"),
            ("辅助功能", native_input(), "Privacy_Accessibility"),
        ] {
            setting_row(ui, title, |ui| {
                if allowed {
                    let color = Palette::get(ui).success;
                    ui.label(RichText::new("已允许").color(color).size(13.0));
                } else {
                    let button =
                        Button::new(RichText::new("去授权").color(Palette::get(ui).accent))
                            .frame(false)
                            .min_size(egui::vec2(66.0, 32.0));
                    if ui.add(button).clicked() {
                        crate::native_settings::privacy::open(pane);
                    }
                }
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
        let enabled = login_item::enabled();
        setting_row(ui, "登录时自动启动", |ui| {
            if panel::toggle(ui, enabled, true, "登录时自动启动").clicked() {
                login_item::set(!enabled);
            }
        });
    }
    // Elsewhere the system starts it: the Windows service with Windows, the lab build from Start.
    #[cfg(not(target_os = "macos"))]
    {
        let how = if state["service"] == true { "随系统启动" } else if state["lab"] == true { "从开始菜单启动" } else { "由系统管理" };
        setting_row(ui, "自动启动", |ui| { ui.label(RichText::new(how).weak()); });
    }
    #[cfg(target_os = "macos")]
    let _ = state;
}

impl ApplicationHandler<Event> for Desktop {
    fn resumed(&mut self, event_loop: &ActiveEventLoop) {
        if self.gfx.is_some() {
            return;
        }
        let ctx = egui::Context::default();
        gfx::install_panel_fonts(&ctx);
        panel::configure(&ctx);
        ctx.options_mut(|options| {
            options.theme_preference = self.appearance.egui();
            options.fallback_theme = egui::Theme::Light;
        });
        let attributes = Window::default_attributes()
            .with_title("灵栖远程")
            .with_window_icon(gfx::window_icon())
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
                gfx.window.set_title(if matches!(self.page.as_str(), "devices" | "workbench" | "storage") {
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
    fn remote_control_hides_the_settings_window() {
        assert!(remotely_controlled(&json!({ "status": { "desktop": { "agentActive": true } } })));
        assert!(remotely_controlled(&json!({ "status": { "desktop": { "heldBy": "MacBook" } } })));
        assert!(!remotely_controlled(&json!({ "status": { "desktop": { "agentActive": true, "ownerHolds": true } } })));
        assert!(!remotely_controlled(&json!({ "status": { "desktop": { "agentActive": false } } })));
        assert!(!remotely_controlled(&json!({})));
    }

    #[test]
    fn a_computer_without_a_screen_has_a_terminal_and_nothing_to_watch() {
        let given = |commands: bool| json!({ "permissions": { "mode": "control", "commands": commands } });
        for (peer, desktop, terminal) in [
            (json!({ "platform": "win32" }), true, true),
            (json!({ "platform": "linux" }), false, true),
            (json!({ "platform": "linux", "desktop": true }), true, true),
            (json!({ "platform": "darwin", "desktop": false }), false, true),
            // Asked for when it is opened; where one may only look there is nothing to ask for.
            (json!({ "platform": "win32", "assist": given(false) }), true, true),
            (json!({ "platform": "win32", "assist": { "permissions": { "mode": "view", "commands": false } } }), true, false),
            (json!({ "platform": "win32", "assist": given(true) }), true, true),
            (json!({ "platform": "linux", "organizationShare": given(false) }), false, false),
        ] {
            assert_eq!((has_desktop(&peer), has_terminal(&peer)), (desktop, terminal), "{peer}");
        }
    }

    #[test]
    fn appearance_follows_system_changes_with_manual_overrides() {
        let ctx = egui::Context::default();
        ctx.options_mut(|options| options.fallback_theme = egui::Theme::Light);
        for (mode, system_theme, expected) in [
            (Appearance::System, None, egui::Theme::Light),
            (
                Appearance::System,
                Some(egui::Theme::Dark),
                egui::Theme::Dark,
            ),
            (
                Appearance::System,
                Some(egui::Theme::Light),
                egui::Theme::Light,
            ),
            (
                Appearance::Light,
                Some(egui::Theme::Dark),
                egui::Theme::Light,
            ),
            (
                Appearance::Dark,
                Some(egui::Theme::Light),
                egui::Theme::Dark,
            ),
            (
                Appearance::System,
                Some(egui::Theme::Light),
                egui::Theme::Light,
            ),
        ] {
            ctx.set_theme(mode.egui());
            let mut output = ctx.run_ui(
                egui::RawInput {
                    system_theme,
                    ..Default::default()
                },
                |_| {},
            );
            output.textures_delta.clear();
            assert_eq!(ctx.theme(), expected);
        }
    }

    fn draw_at_minimum_width(desktop: &mut Desktop) -> egui::FullOutput {
        let context = egui::Context::default();
        panel::configure(&context);
        context.set_theme(egui::ThemePreference::Light);
        let mut output = context.run_ui(
            egui::RawInput {
                screen_rect: Some(egui::Rect::from_min_size(
                    egui::Pos2::ZERO,
                    egui::vec2(560.0, 400.0),
                )),
                ..Default::default()
            },
            |ui| desktop.draw(ui),
        );
        output.textures_delta.clear();
        output
    }

    #[test]
    fn device_search_is_visible_beside_the_heading_at_minimum_width() {
        let output = draw_at_minimum_width(&mut Desktop::model());
        let position = |label| {
            output
                .shapes
                .iter()
                .find_map(|clipped| match &clipped.shape {
                    egui::epaint::Shape::Text(text) if text.galley.text() == label => {
                        Some((text.pos, clipped.clip_rect.contains(text.pos)))
                    }
                    _ => None,
                })
        };
        let (heading, _) = position("我的设备").expect("devices heading");
        let (search, visible) = position("搜索设备").expect("visible search field");
        assert!(visible && search.x > heading.x && (search.y - heading.y).abs() < 14.0);
    }

    #[test]
    fn plugin_management_is_in_settings_only_and_clears_on_logout() {
        let mut desktop = Desktop::model();
        desktop.state = json!({"type":"state","plugins":true, "services":false,"status":{"configured":true,"account":"A"}});
        let contains = |o: &egui::FullOutput, expected:&str| o.shapes.iter().any(|s|
            matches!(&s.shape,egui::epaint::Shape::Text(t) if t.galley.text() == expected && s.clip_rect.contains(t.pos)));
        let devices=draw_at_minimum_width(&mut desktop);
        assert!(!contains(&devices,"插件中心"));
        assert!(contains(&devices,"我的设备"));
        assert!(!contains(&devices,"服务"));
        desktop.state["services"] = json!(true);
        let with_services = draw_at_minimum_width(&mut desktop);
        assert!(contains(&with_services,"设备") && contains(&with_services,"服务"));
        assert!(!contains(&with_services,"插件中心"));
        desktop.state["services"] = json!(false);
        desktop.line(json!({"type":"focus","tab":"plugins"}));
        desktop.plugins.preview("install");
        let plugin=draw_at_minimum_width(&mut desktop);
        assert_eq!(desktop.page,"plugins");
        assert_eq!(desktop.settings_page, "plugins");
        assert!(contains(&plugin, "返回设备"));
        assert!(contains(&plugin, "插件中心"));
        assert!(contains(&plugin,"一键安装"));
        desktop.line(json!({"type":"state","plugins":true,"status":{"configured":false}}));
        let logout=draw_at_minimum_width(&mut desktop);
        assert!(contains(&logout,"登录灵栖"));
        assert!(!contains(&logout,"一键安装"));
    }

    #[test]
    fn native_storage_tab_renders_composition_and_local_disk() {
        let mut desktop = Desktop::model();
        desktop.state = json!({
            "type": "state", "plugins": true, "services": true, "storageAvailable": true,
            "status": { "configured": true, "online": true, "account": "A" }
        });
        let contains = |o: &egui::FullOutput, expected: &str| o.shapes.iter().any(|s|
            matches!(&s.shape, egui::epaint::Shape::Text(t) if t.galley.text() == expected && s.clip_rect.contains(t.pos)));
        let home = draw_at_minimum_width(&mut desktop);
        assert!(contains(&home, "设备") && contains(&home, "服务") && contains(&home, "存储"));
        assert!(!contains(&home, "共享存储"));

        desktop.line(json!({ "type": "focus", "tab": "storage" }));
        assert_eq!(desktop.page, "storage");
        desktop.line(json!({
            "type": "panel",
            "tab": "storage",
            "data": {
                "type": "state",
                "available": true,
                "device": "dev-win",
                "tier": "bridge",
                "canOpen": true,
                "settings": { "mode": "cache", "root": "C:\\Users\\a\\共享存储", "defaultRoot": true, "storeDir": "D:\\linxiq-pool", "cacheBytes": 21474836480u64, "lightBytes": 1048576u64, "projects": ["demo"] },
                "stats": { "usedBytes": 1024, "objectCount": 1 },
                "plans": [{ "id": "bridge", "quotaBytes": 10737418240u64, "used": 0, "coldDays": 14 }],
                "items": [
                    { "path": "demo/readme.md", "size": 256, "rev": 3, "pin": [], "replicas": ["dev-win"] },
                    { "path": "old-trash/gone.txt", "size": 12, "rev": 2, "pin": [], "replicas": [], "deletedAt": 1700000000000u64 }
                ],
                "nodes": [
                    { "device": "dev-win", "name": "HOME-PC", "platform": "win32", "online": true, "mode": "cache", "storeDir": "D:\\linxiq-pool", "usedBytes": 1024, "cacheBytes": 21474836480u64, "projects": ["demo"] },
                    { "device": "dev-linux", "name": "linux-nas", "platform": "linux", "headless": true, "online": true, "mode": "backup", "storeDir": "/data/pool", "usedBytes": 2048, "cacheBytes": 214748364800u64, "projects": [] }
                ]
            }
        }));
        let rendered = draw_at_minimum_width(&mut desktop);
        assert!(contains(&rendered, "打开目录"));
        assert!(contains(&rendered, "总容量 220 GB"));
        assert!(contains(&rendered, "HOME-PC"));
        assert!(contains(&rendered, "配置"));
        assert!(contains(&rendered, "D:\\linxiq-pool"));
        assert!(!contains(&rendered, "文件与项目"));
        assert!(!contains(&rendered, "设备与供盘"));
        assert!(!contains(&rendered, "项目授权"));
        assert!(!contains(&rendered, "云端方案"));
        assert!(!contains(&rendered, "常驻项目"));
        assert!(!contains(&rendered, "全量备份"));

        desktop.storage.preview_edit_self();
        let context = egui::Context::default();
        panel::configure(&context);
        context.set_theme(egui::ThemePreference::Light);
        let mut tall = context.run_ui(
            egui::RawInput {
                screen_rect: Some(egui::Rect::from_min_size(egui::Pos2::ZERO, egui::vec2(760.0, 720.0))),
                ..Default::default()
            },
            |ui| desktop.draw(ui),
        );
        tall.textures_delta.clear();
        assert!(contains(&tall, "选择文件夹"));
        assert!(!contains(&tall, "常驻项目"));
        assert!(!contains(&tall, "全量备份"));
        assert!(contains(&tall, "其他设备 · 1"));
        assert!(contains(&tall, "linux-nas"));
    }

    #[test]
    fn settings_rail_opens_plugins_and_back_returns_to_devices() {
        use egui_kittest::kittest::Queryable;
        let mut desktop = Desktop::model();
        desktop.state = json!({"type":"state","plugins":true,"services":true,
            "status":{"configured":true,"online":true,"account":"A"}});
        let mut harness = egui_kittest::Harness::builder()
            .with_size(egui::vec2(560.0, 400.0))
            .with_context_setup(|ctx| {
                gfx::install_panel_fonts(ctx);
                panel::configure(ctx);
            })
            .build_ui_state(|ui, desktop: &mut Desktop| desktop.draw(ui), desktop);
        harness.run_steps(3);
        harness.get_by_label("设置").click();
        harness.run_steps(3);
        assert_eq!(harness.state().page, "access");
        harness.get_by_label("插件中心").click();
        harness.run_steps(3);
        assert_eq!(harness.state().page, "plugins");
        harness.get_by_label("返回设备").click();
        harness.run_steps(3);
        assert_eq!(harness.state().page, "devices");
        harness.get_by_label("设置").click();
        harness.run_steps(3);
        assert_eq!(harness.state().page, "plugins");
    }

    #[test]
    fn organization_shared_computers_are_listed_after_the_accounts_own_under_their_organization() {
        let mut desktop = Desktop::model();
        let share = |org: &str, mode: &str| json!({ "organizationId": org, "organizationName": org, "grantId": org, "permissions": { "mode": mode } });
        desktop.state = json!({ "status": { "configured": true }, "devices": [
            { "deviceId": "a", "name": "STUDIO-PC", "platform": "win32", "online": true, "organizationShare": share("设计组", "control") },
            { "deviceId": "b", "name": "OWN-PC", "platform": "win32", "online": true },
            { "deviceId": "c", "name": "LAB-MAC", "platform": "darwin", "online": false, "organizationShare": share("实验室", "view") },
        ] });
        let output = draw_at_minimum_width(&mut desktop);
        let y = |label: &str| {
            output.shapes.iter().find_map(|clipped| match &clipped.shape {
                egui::epaint::Shape::Text(text) if text.galley.text() == label => Some(text.pos.y),
                _ => None,
            })
        };
        let own = y("OWN-PC").expect("own computer");
        let section = y("组织共享 · 2").expect("shared section");
        let lab = y("实验室 · 1").expect("first organization");
        let lab_mac = y("LAB-MAC").expect("view-only computer");
        let design = y("设计组 · 1").expect("second organization");
        let studio = y("STUDIO-PC").expect("shared computer");
        assert!(own < section && section < lab && lab < lab_mac && lab_mac < design && design < studio);
        assert!(y("· 仅查看").is_some() && y("· 可控制").is_some());
        // The account's own list shows no empty state when it has a computer.
        assert!(y("还没有其他设备").is_none());
    }

    fn text_present(output: &egui::FullOutput, wanted: &str) -> bool {
        output.shapes.iter().any(|clipped| {
            matches!(&clipped.shape, egui::epaint::Shape::Text(text)
                if text.galley.text() == wanted && clipped.clip_rect.contains(text.pos))
        })
    }

    #[test]
    fn resume_from_notice_and_settings_turns_pausing_off() {
        assert_eq!(access_toggle(&json!({ "paused": true })), json!({ "enabled": false }));
        assert_eq!(access_toggle(&json!({ "paused": false })), json!({ "enabled": true }));
    }

    #[test]
    fn device_page_has_no_permanent_access_bar_when_online() {
        let mut desktop = Desktop::model();
        desktop.state = json!({ "type": "state", "devices": [
            { "deviceId": "a", "name": "STUDIO-PC", "platform": "win32", "online": true }],
            "status": { "configured": true, "online": true, "account": "A", "paused": false, "switches": { "files": true, "exec": true } } });
        let output = draw_at_minimum_width(&mut desktop);
        assert!(text_present(&output, "STUDIO-PC"));
        assert!(!text_present(&output, "本机可被控"));
        assert!(!text_present(&output, "暂停接入"));
        assert!(!text_present(&output, "已暂停接入"));
        // Without screen-recording / input permission (common on macOS) the permission notice replaces the old bar.
        if cfg!(target_os = "macos") && (!native_recording() || !native_input()) {
            assert!(text_present(&output, "去设置查看"));
        } else {
            assert!(!text_present(&output, "去设置查看"));
        }

        // Paused: a prompt with the way to resume, still not the old permanent bar.
        desktop.state["status"]["paused"] = json!(true);
        let paused = draw_at_minimum_width(&mut desktop);
        assert!(text_present(&paused, "恢复接入"));
        assert!(paused.shapes.iter().any(|clipped| match &clipped.shape {
            egui::epaint::Shape::Text(text) => text.galley.text().contains("已暂停接入"),
            _ => false,
        }));
        assert!(!text_present(&paused, "本机可被控"));

        // Settings → 本机接入 keeps the control and its pause button.
        desktop.state["status"]["paused"] = json!(false);
        desktop.page = "access".into();
        desktop.settings_page = "access".into();
        let settings = draw_at_minimum_width(&mut desktop);
        assert!(text_present(&settings, "暂停接入"));
        // On macOS in tests system permissions are not granted, so the status label may be a permission prompt.
        assert!(
            text_present(&settings, "本机可被控")
                || settings.shapes.iter().any(|clipped| match &clipped.shape {
                    egui::epaint::Shape::Text(text) => text.galley.text().contains("屏幕录制权限")
                        || text.galley.text().contains("本机仅可查看"),
                    _ => false,
                })
        );
    }

    #[test]
    fn device_page_reconnecting_shows_a_way_to_the_connection_settings() {
        let mut desktop = Desktop::model();
        desktop.state = json!({ "type": "state", "devices": [], "status": { "configured": true, "online": false, "account": "A" } });
        let output = draw_at_minimum_width(&mut desktop);
        assert!(output.shapes.iter().any(|clipped| match &clipped.shape {
            egui::epaint::Shape::Text(text) => text.galley.text().contains("连接异常"),
            _ => false,
        }));
        assert!(text_present(&output, "去设置查看"));
    }

    #[test]
    fn settings_content_stacks_below_heading_at_minimum_width() {
        let mut desktop = Desktop::model();
        desktop.page = "access".into();
        desktop.state = json!({ "status": { "configured": true, "online": true, "switches": { "files": false, "exec": false } } });
        let output = draw_at_minimum_width(&mut desktop);
        let position = |label| {
            output
                .shapes
                .iter()
                .find_map(|clipped| match &clipped.shape {
                    egui::epaint::Shape::Text(text)
                        if text.galley.text() == label && text.pos.x > 149.0 =>
                    {
                        Some((text.pos, clipped.clip_rect.contains(text.pos)))
                    }
                    _ => None,
                })
        };
        let (heading, _) = position("本机接入").expect("content heading");
        let (files, files_visible) = position("允许远程读写文件").expect("file access row");
        let (terminal, terminal_visible) = position("允许终端").expect("terminal access row");
        assert!(heading.y < files.y && files.y < terminal.y);
        assert!((heading.x - files.x).abs() < 2.0 && (files.x - terminal.x).abs() < 2.0);
        assert!(files_visible && terminal_visible);
        assert!(position("允许终端").is_some());
    }

    #[test]
    fn opening_web_permissions_from_the_rail_keeps_the_current_settings_page() {
        use egui_kittest::kittest::Queryable;
        let mut desktop = Desktop::model();
        desktop.page = "access".into();
        desktop.state = json!({"type":"state", "accessScope":1, "status":{"configured":true,"online":true,"account":"A"}});
        let mut harness = egui_kittest::Harness::builder()
            .with_size(egui::vec2(560.0, 400.0))
            .with_context_setup(|ctx| {
                gfx::install_panel_fonts(ctx);
                panel::configure(ctx);
            })
            .build_ui_state(|ui, desktop: &mut Desktop| desktop.draw(ui), desktop);
        harness.run_steps(3);
        harness.get_by_label("权限（网页）").click();
        harness.run_steps(3);
        assert_eq!(harness.state().page, "access");
        assert_eq!(harness.state().settings_page, "access");
        assert!(harness.state().access_pending.is_some());
    }

    #[test]
    fn access_center_lookup_does_not_use_the_pending_slot_for_local_actions() {
        let mut desktop = Desktop::model();
        desktop.state = json!({ "accessScope": 1 });
        desktop.open_access_center();
        let web = desktop.access_pending.expect("web action id");
        assert!(desktop.pending.is_none());
        desktop.action("pause", json!({ "enabled": true }));
        assert_ne!(desktop.pending, Some(web));

        desktop.line(json!({ "type": "state", "accessScope": 2 }));
        desktop.line(json!({ "type": "result", "id": web, "action": "access-center" }));
        assert!(desktop.access_pending.is_none() && desktop.access_result.is_none());
        assert!(desktop.pending.is_some());
    }
}

/// Images of the device and settings windows for reviewing their look, from the data a real computer shows:
/// `LINXIQ_UI_PREVIEW=<folder> cargo test --release ui_preview -- --ignored` writes one PNG per page and appearance.
#[cfg(test)]
mod ui_preview {
    use super::*;

    fn state() -> Value {
        json!({ "type": "state", "service": true, "browserAvailable": true, "services": true, "loading": false,
            "status": { "name": "TOWER-PC", "version": "0.10.21-rc.42", "configured": true, "online": true, "account": "me@example.test",
                "server": "https://remote.example.test", "switches": { "files": true, "exec": true, "lockAfterRemote": false },
                "hud": { "motion": false }, "canvas": { "refused": [{ "owner": "a1", "name": "Codex" }] } },
            "devices": [
                { "deviceId": "mac", "name": "MacBook", "platform": "darwin", "online": true, "physicalDeviceId": "7392330c-0000-4000-8000-00000000abcd" },
                { "deviceId": "k50", "name": "OFFICE-PC", "platform": "win32", "online": true },
                { "deviceId": "srv", "name": "relay-tw", "platform": "linux", "online": true, "desktop": false, "physicalDeviceId": "a1b2330c-0000-4000-8000-0000940332aa" },
                { "deviceId": "wt", "name": "LAB-PC", "platform": "win32", "online": true,
                  "organizationShare": { "organizationName": "示例团队", "permissions": { "mode": "control" } } }] })
    }

    fn panel(tab: &str) -> Value {
        let hour = 3_600_000u64;
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64;
        match tab {
            "clients" => json!({ "type": "state", "deviceCount": 3, "clientCount": 9, "unlocked": false,
                "organizations": [{ "id": "org", "name": "示例团队" }],
                "devices": [
                    { "name": "TOWER-PC", "self": true, "online": true, "platform": "Windows", "clients": [
                        { "deviceId": "a", "label": "灵栖", "source": "linxiq", "online": true, "version": "0.10.21-rc.42", "own": true },
                        { "deviceId": "b", "label": "DSH", "source": "dsh", "online": true, "version": "1.11.0" },
                        { "deviceId": "c", "label": "浏览器扩展 · Edge", "source": "linxiq-browser", "online": false, "lastSeenAt": now - 9 * 24 * hour },
                        { "deviceId": "d", "label": "Agent · antigravity", "source": "linxiq-agent", "online": false, "lastSeenAt": now - hour / 2 },
                        { "deviceId": "e", "label": "Codex", "source": "codex", "online": false, "lastSeenAt": now - 2 * hour }],
                      "share": { "deviceId": "home", "organizations": [] } },
                    { "name": "OFFICE-PC", "online": true, "platform": "Windows", "clients": [
                        { "deviceId": "f", "label": "灵栖", "source": "linxiq", "online": true, "version": "0.10.21-rc.42" }],
                      "share": { "deviceId": "k50", "organizations": [{ "organizationId": "org", "organizationName": "示例团队",
                        "permissions": { "mode": "control", "files": true, "commands": true, "agents": true } }] } },
                    { "name": "MacBook", "online": true, "platform": "macOS", "clients": [
                        { "deviceId": "g", "label": "灵栖", "source": "linxiq", "online": true, "version": "0.10.21-rc.42" },
                        { "deviceId": "h", "label": "Claude Code", "source": "claude-code", "online": true },
                        { "deviceId": "i", "label": "Codex", "source": "codex", "online": false, "lastSeenAt": now - 5 * hour }],
                      "share": { "deviceId": "mac", "organizations": [] } }] }),
            "organizations" => json!({ "type": "state", "selected": "org",
                "organizations": [{ "id": "org", "name": "示例团队", "role": "admin", "memberCount": 2, "deviceCount": 2 },
                    { "id": "home", "name": "家里", "role": "member", "memberCount": 3, "deviceCount": 1 }],
                "detail": { "name": "示例团队", "role": "admin",
                    "members": [{ "email": "me@example.test", "role": "admin" }, { "email": "second@example.test", "role": "member" }],
                    "devices": [
                        { "name": "OFFICE-PC", "online": true, "mine": true, "permissions": { "mode": "control", "files": true, "commands": true, "agents": true } },
                        { "name": "LAB-PC", "online": true, "owner": "second@example.test", "permissions": { "mode": "control", "files": true, "commands": true, "agents": true } }] },
                "computers": [{ "name": "TOWER-PC", "self": true, "deviceId": "home", "organizations": [] },
                    { "name": "OFFICE-PC", "deviceId": "k50", "organizations": [{ "organizationId": "org", "organizationName": "示例团队",
                        "permissions": { "mode": "control", "files": true, "commands": true, "agents": true } }] }] }),
            "invites" => json!({ "type": "state", "limit": 10, "signupUrl": "https://remote.example.test/app/signup",
                "password": { "action": "create" },
                "invites": [{ "inviteId": "i1", "expiresAt": now + 6 * 24 * hour }, { "inviteId": "i2", "email": "friend@example.test", "expiresAt": now + 2 * 24 * hour }] }),
            "assist" => json!({ "type": "state", "available": true, "code": "482913576", "codeText": "482 913 576", "passwordText": "k7m2px",
                "enabled": true, "confirm": true, "permissions": { "mode": "control", "files": true, "commands": false, "agents": false },
                "password": { "state": "set", "ready": true },
                "request": { "id": "r", "controller": { "name": "MacBook", "kind": "person", "guest": true },
                    "permissions": { "mode": "control", "files": true }, "source": "password", "expiresAt": now + 20_000 },
                "sessions": [{ "grantId": "g", "controller": { "name": "TOWER-PC-claude-code", "kind": "agent", "guest": false },
                    "permissions": { "mode": "control", "files": true, "commands": true, "agents": true }, "endsAt": now + 90 * 60_000 }],
                "invites": [{ "id": "i", "recipient": "bob@example.test", "permissions": { "mode": "control", "files": true, "commands": true, "agents": true }, "redeemBy": now + hour }],
                "created": { "code": "k7m2p-x9q4r-abcde-fghjk", "redeemBy": now + hour, "sessionMinutes": 120 } }),
            "browsers" => json!({ "type": "state", "shipped": "0.8.5", "notice": "已同步 xiaohongshu.com：Chrome · 默认：12 项",
                "browsers": [
                    { "name": "Microsoft Edge", "brand": "edge", "profiles": [{ "dir": "Default", "name": "默认", "connected": true, "installed": true, "byLinxiq": true, "version": "0.8.5" }] },
                    { "name": "Google Chrome", "brand": "chrome", "profiles": [
                        { "dir": "Default", "name": "默认", "connected": true, "installed": true, "byLinxiq": true, "version": "0.8.4" },
                        { "dir": "Profile 1", "name": "工作", "installed": false }] }],
                "connected": [{ "id": "edge", "name": "Edge · 默认" }, { "id": "chrome", "name": "Chrome · 默认" }],
                "sites": [
                    { "site": "douyin.com", "label": "抖音", "has": { "edge": 18, "chrome": 0 } },
                    { "site": "xiaohongshu.com", "label": "小红书", "has": { "edge": 12, "chrome": 12 } },
                    { "site": "github.com", "label": "GitHub", "has": { "edge": 0, "chrome": 0 } }],
                "agentBrowsers": [
                    { "id": "agent-3f9a2c", "name": "小红书", "brand": "edge", "running": true },
                    { "id": "agent-77b1e0", "name": "小红书号2", "brand": "edge", "running": false },
                    { "id": "agent-0c4d11", "name": "工作", "brand": "chrome", "running": false }] }),
            "proxies" => json!({ "type": "state",
                "gateway": { "running": true, "leaseCount": 1, "leases": [{ "leaseId": "l1", "ownerId": "browser:agent-3f9a2c", "port": 18001, "exitIp": "192.0.2.11", "country": "TW", "timezone": "Asia/Taipei" }] },
                "sources": [{ "id": "src-1", "name": "TW家宽", "bucket": "residential", "kind": "subscription", "maskedUrl": "https://sub.example.com", "nodeCount": 2 }],
                "nodes": [{ "id": "n1", "name": "TW-01", "country": "TW", "exitIp": "192.0.2.11", "ipRisk": "residential", "latencyMs": 85 }] }),
            "workbench" => json!({ "type": "state", "available": true, "tunnel": { "running": true, "connections": 4, "protocol": "http2", "connected": { "protocol": "http2", "location": "hkg08" } }, "workbench": "https://linxiq.cn:20443/app/services", "notice": "已发布「OpenGame」",
                "items": [
                    { "key": "opengame", "name": "OpenGame", "target": "http://localhost:3000", "entry": "/play?level=2", "url": "https://opengame-k3x9q2-dev.linxiq.com/play?level=2", "status": "online" },
                    { "key": "comfyui", "name": "ComfyUI", "target": "http://192.168.1.20:8188", "status": "pending" },
                    { "key": "fs", "name": "文件系统", "target": "stdio://localhost/3f2a9c0d1e2b4a5c", "mcp": "stdio", "command": "npx -y @modelcontextprotocol/server-filesystem ~/Documents",
                      "url": "https://fs-q8w2e1-dev.linxiq.com/", "status": "online", "sessions": 1 }],
                "accountServices": { "canManage": true,
                    "organizations": [{ "id": "org", "name": "示例团队" }, { "id": "home", "name": "家里" }],
                    "owned": [
                        { "id": "s1", "name": "OpenGame", "host": "opengame-k3x9q2-dev.linxiq.com", "url": "https://opengame-k3x9q2-dev.linxiq.com/play?level=2", "target": "http://localhost:3000", "entry": "/play?level=2",
                          "device": "MacBook", "status": "online", "paused": false, "grants": [{ "userId": "u2", "email": "bob@example.test" }], "shares": [{ "id": "sh1", "kind": "link" }],
                          "organizations": [{ "id": "org", "name": "示例团队" }], "recentCalls": { "summary": "最近调用 · 7 天内 128 次请求", "callers": ["你（浏览器）· 3 分钟前", "bob@example.test（账号外）· 2 小时前"] } },
                        { "id": "s2", "name": "小红书预览", "host": "app-sadgx3-dev.linxiq.com", "url": "https://app-sadgx3-dev.linxiq.com/", "target": "http://127.0.0.1:8790",
                          "device": "TOWER-PC", "status": "online", "paused": false, "grants": [], "shares": [], "by": { "kind": "agent", "name": "Antigravity" } },
                        { "id": "s3", "name": "dsh-local", "host": "dsh-local-irxrux-dev.linxiq.com", "url": "https://dsh-local-irxrux-dev.linxiq.com/", "target": "http://127.0.0.1:3443",
                          "device": "TOWER-PC", "status": "app-down", "error": "连接被拒绝（应用没启动？）", "paused": false, "grants": [], "shares": [] },
                        { "id": "s4", "name": "雾隐荒原-demo", "host": "demo-krxuj5-dev.linxiq.com", "url": "https://demo-krxuj5-dev.linxiq.com/", "target": "http://127.0.0.1:5173",
                          "device": "gcp-tw", "status": "paused", "paused": true, "grants": [], "shares": [], "by": { "kind": "cli", "name": "命令行" } },
                        { "id": "s5", "name": "文件系统", "host": "fs-q8w2e1-dev.linxiq.com", "url": "https://fs-q8w2e1-dev.linxiq.com/", "target": "stdio://localhost/3f2a9c0d1e2b4a5c",
                          "device": "MacBook", "status": "online", "paused": false, "grants": [], "shares": [], "by": { "kind": "cli", "name": "命令行" },
                          "recentCalls": { "summary": "最近调用 · 7 天内 46 次请求", "callers": ["Agent「Claude Code」· 刚刚", "连接器「claude.ai」· 1 天前"] } }],
                    "shared": [{ "id": "x1", "name": "团队看板", "url": "https://board-p2k8sd-dev.linxiq.com/", "device": "LAB-PC", "status": "online", "owner": "se***@example.test",
                        "organizations": [{ "id": "org", "name": "示例团队" }] }] } }),
            "vault" => json!({ "type": "state", "state": "open", "items": 2, "passwordLock": false, "rescueCode": "7KQ2M-X9PDR-4TNWB-HC3ZV-8EYGF-J",
                "passkeys": [{ "id": "Xk3pQ9zL", "label": "通行密钥 Xk3pQ9" }],
                "secrets": [{ "id": "s1", "name": "openai", "kind": "api-key", "hosts": ["api.openai.com"], "command": false },
                    { "id": "s2", "name": "数据库", "kind": "database", "hosts": [], "command": true }],
                "grants": [{ "secret": "s1", "name": "openai", "agent": "MacBook · Claude Code", "at": 0 }],
                "handoffs": [{ "id": "h1", "name": "TOWER-PC", "code": "482 913", "at": 0 }],
                "guard": { "installed": false },
                "devices": { "confirmed": 6, "pending": [{ "id": "d1", "name": "LAB-PC · Claude Code", "platform": "linux", "role": "client", "agent": true, "code": "305 117", "changed": false }] },
                "uses": [{ "at": crate::manage::now_ms() - 180_000, "agent": "MacBook · Claude Code", "name": "openai", "mode": "request", "host": "api.openai.com", "device": "DESK-PC", "ok": true },
                    { "at": crate::manage::now_ms() - 7_200_000, "agent": "MacBook · Codex", "name": "openai", "mode": "request", "host": "example.com", "device": "DESK-PC", "ok": false, "refused": "SECRET_HOST_REFUSED" }] }),
            "flows" => json!({ "type": "state", "computer": "MacBook",
                "flows": [
                    { "id": "f1", "name": "看 GitHub 项目的最新发布", "description": "打开项目的发布页，读出最近几个版本", "sites": ["github.com"], "version": 1, "by": "MacBook",
                      "params": [{ "name": "repo", "description": "仓库，例如 trycua/cua" }],
                      "steps": ["打开 https://github.com/{{repo}}/releases", "等页面出现「Releases」", "读页面的文字"] },
                    { "id": "f2", "name": "查快递", "sites": ["kuaidi.example.com"], "version": 3, "by": "TOWER-PC",
                      "params": [{ "name": "number", "description": "运单号" }],
                      "steps": ["打开 https://kuaidi.example.com/", "点「同意」（找不到就跳过）（第一次来时的提示）", "在「运单号」里填 {{number}}", "点「查询」（button）", "等页面出现「物流信息」", "读「物流信息」的文字"] }],
                "sites": [
                    { "host": "github.com", "notes": ["公开仓库的页面不用登录就能看"] },
                    { "host": "xiaohongshu.com", "pace": "human", "notes": ["发布前先给本人看一眼", "登录要扫码"] }],
                "proposals": [{ "id": "p1", "by": "Claude Code", "kind": "add", "name": "在 12306 查余票", "reason": "每周五都要查回家的票" }] }),
            "conventions" => json!({ "type": "state", "canApprove": true, "computer": "MacBook", "notice": "已保存，会同步到账号里的其他电脑",
                "entries": [
                    { "id": "a1", "scope": "general", "text": "付款、发布、删除前先问我", "by": "MacBook" },
                    { "id": "a2", "scope": "task", "text": "小红书依依号 → TOWER-PC/Agent·小红书", "by": "MacBook" },
                    { "id": "a3", "scope": "task", "text": "X 的查询和发帖 → TOWER-PC/Edge", "by": "MacBook" },
                    { "id": "a4", "scope": "computer:TOWER-PC", "text": "主力机：短视频、小红书、Unity；RTX 3060", "by": "MacBook" },
                    { "id": "a5", "scope": "browser:TOWER-PC/Edge", "text": "已登录 X、Google", "by": "MacBook" }],
                "proposals": [
                    { "id": "p1", "by": "Codex", "at": 1, "reason": "用户说以后渲染都放 26 主机", "change": { "kind": "add", "scope": "task", "text": "Blender 渲染、训练 → 26 主机（RTX 4090）" } }] }),
            "add" => json!({ "type": "state", "site": "https://linxiq.example.test", "coded": true,
                "commands": { "linux": "curl -fsSL https://linxiq.example.test/install/host.sh | sh", "agentWindows": "irm https://linxiq.example.test/install/agent.ps1 | iex", "agentMac": "curl -fsSL https://linxiq.example.test/install/agent.sh | sh" },
                "made": { "command": "curl -fsSL https://linxiq.example.test/install/host.sh | sh -s -- --code k7mp2-9xwq4-hd3nt-c8vre-6jbys", "reach": true, "control": false,
                    "expiresAt": std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64 + 571_000 } }),
            "ssh" => json!({ "type": "state", "notice": "已把 DESK-PC 的公钥加到 root@203.0.113.10",
                "computers": [{ "deviceId": "mac", "name": "MacBook", "platform": "darwin", "self": true }, { "deviceId": "pc", "name": "DESK-PC", "platform": "win32", "self": false }],
                "prefill": { "request": "r1", "device": "pc", "deviceName": "DESK-PC", "host": "203.0.113.10", "port": 22, "user": "root", "name": "hk-relay", "by": "Codex",
                    "reason": "用户说以后在 DESK-PC 上直接连中转机" },
                "publicKey": { "device": "pc", "name": "DESK-PC", "publicKey": "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleExampleExampleExampleExample0000 linxiq:DESK-PC" },
                "result": { "device": "pc", "name": "DESK-PC", "host": "203.0.113.10", "port": 22, "user": "root", "added": true, "made": true, "verified": true,
                    "fingerprint": "SHA256:AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdEfG", "config": "hk-relay" } }),
            "agents" => json!({ "type": "state", "skill": true, "notice": "Claude Code、Cursor 已接入，重启它以后就能用。WorkBuddy 的技能装好了，还差 MCP：点它旁边的“复制 MCP 配置”，粘贴到它的设置里。",
                "agents": [
                    { "id": "claude-code", "name": "Claude Code", "detected": true, "state": "ready", "lacks": [], "mcp": { "state": "ours" }, "skills": [{ "state": "ours" }] },
                    { "id": "codex", "name": "Codex", "detected": true, "state": "stale", "lacks": ["mcp"], "mcp": { "state": "stale" }, "skills": [{ "state": "ours" }] },
                    { "id": "cursor", "name": "Cursor", "detected": true, "state": "partial", "lacks": ["skill"], "mcp": { "state": "ours" }, "skills": [{ "state": "missing" }] },
                    { "id": "antigravity", "name": "Antigravity", "detected": true, "state": "none", "lacks": ["mcp", "skill"], "mcp": { "state": "missing" }, "skills": [{ "state": "missing" }] },
                    { "id": "workbuddy", "name": "WorkBuddy", "detected": true, "state": "partial", "lacks": ["mcp"], "config": { "linxiq": { "command": "linxiq", "args": ["mcp"] } }, "mcp": { "state": "manual" }, "skills": [{ "state": "ours" }] },
                    { "id": "windsurf", "name": "Windsurf", "detected": false, "state": "none", "lacks": ["mcp", "skill"], "mcp": { "state": "missing" }, "skills": [{ "state": "missing" }] }],
                "shared": { "dir": "~/.agents/skills/linxiq", "state": "ours" },
                "config": { "mcpServers": { "linxiq": { "command": "/Users/me/.local/bin/linxiq", "args": ["mcp"] } } },
                "prompt": "请把你自己接入灵栖（linxiq）……",
                "allowed": [{ "agent": "codebuddy", "name": "CodeBuddy", "at": "2026-12-15T09:30:00Z" }],
                "jev": { "enabled": true, "choice": null, "available": true, "reason": null, "key": { "source": "env", "detail": "JEV_API_KEY" },
                    "check": { "ok": true, "at": "2026-12-05T08:00:00Z" }, "endpoint": "https://api.typesafe.ai/v1/systemone", "model": "jev-1.14.0",
                    "proxy": { "mode": "system", "url": "http://127.0.0.1:7897", "source": "windows" },
                    "help": { "env": "setx JEV_API_KEY \"<你的 Jev API key>\"" } } }),
            _ => Value::Null,
        }
    }

    fn render(name: &str, page: &str, dark: bool, height: f32) {
        render_with(name, page, dark, egui::vec2(760.0, height), |_| {})
    }

    fn render_with(name: &str, page: &str, dark: bool, size: egui::Vec2, prepare: impl FnOnce(&mut Desktop)) {
        render_clicking(name, page, dark, size, prepare, None)
    }

    /// As render_with, after clicking the control labelled `click` (a popover, a menu).
    fn render_clicking(name: &str, page: &str, dark: bool, size: egui::Vec2, prepare: impl FnOnce(&mut Desktop), click: Option<&str>) {
        use egui_kittest::kittest::Queryable;
        let Some(folder) = std::env::var_os("LINXIQ_UI_PREVIEW") else { return };
        let mut desktop = Desktop::model();
        desktop.page = page.into();
        if ACCOUNT_PAGES.contains(&page) {
            desktop.manage = Manage::new(ACCOUNT_PAGES.iter().find(|tab| **tab == page).unwrap());
            desktop.manage.line(panel(page));
        }
        if page == "conventions" {
            desktop.conventions.line(panel(page));
        }
        if page == "flows" {
            desktop.flows.line(panel(page));
        }
        if page == "vault" {
            desktop.vault.line(panel(page));
        }
        if page == "ssh" {
            desktop.ssh.line(panel(page));
        }
        if page == "add" {
            desktop.add.line(panel(page));
        }
        if page == "workbench" {
            desktop.services.line(panel(page));
        }
        if page == "proxies" {
            desktop.proxies.line(panel(page));
        }
        if page == "browsers" {
            desktop.browsers.line(panel(page));
        }
        if page == "agents" {
            desktop.agents.line(panel(page));
        }
        if page == "assist" {
            desktop.assist.line(panel(page));
        }
        desktop.state = state();
        prepare(&mut desktop);
        // The first frame only installs the window's fonts and look, as the window does before it draws.
        let mut ready = false;
        let mut harness = egui_kittest::Harness::builder()
            .with_size(size)
            .with_pixels_per_point(2.0)
            .wgpu()
            .build_ui(move |ui| {
                if !ready {
                    gfx::install_panel_fonts(ui.ctx());
                    ui.ctx().set_theme(if dark { egui::Theme::Dark } else { egui::Theme::Light });
                    panel::configure(ui.ctx());
                    ready = true;
                    return;
                }
                desktop.draw(ui)
            });
        harness.run_steps(4);
        if let Some(label) = click {
            harness.get_by_label(label).click();
            harness.run_steps(4);
        }
        let image = harness.render().expect("render");
        let path = std::path::Path::new(&folder).join(format!("{name}-{}.png", if dark { "dark" } else { "light" }));
        image.save(&path).expect("save");
        eprintln!("{}", path.display());
    }

    #[test]
    fn update_states_and_what_can_be_asked() {
        let of = |update: Value| UpdateView::of(&update);
        assert_eq!(of(json!({ "state": "idle" })).button, Some(("检查更新", "look")));
        assert_eq!(of(json!({ "state": "current" })).line, "已是最新版本");
        assert_eq!(of(json!({ "state": "available", "version": "2.0.0" })).button, Some(("立即更新", "now")));
        assert_eq!(of(json!({ "state": "downloading", "version": "2.0.0", "received": 43, "total": 100 })).line, "正在下载 2.0.0  43%");
        assert_eq!(of(json!({ "state": "downloading", "version": "2.0.0" })).line, "正在下载 2.0.0");
        // Somebody operates this computer: not at once, the person is asked first.
        assert_eq!(of(json!({ "state": "waiting", "version": "2.0.0" })).button, Some(("立即更新", "confirm")));
        for state in ["checking", "downloading", "preparing", "installing", "restarting", "managed", "unsupported"] {
            assert_eq!(of(json!({ "state": state })).button, None, "{state}");
        }
        assert_eq!(of(json!({ "state": "error", "error": "fetch failed" })).note.as_deref(), Some("连不上更新服务器，请稍后再试。"));
        assert_eq!(of(json!({ "state": "error", "error": "更新包签名不对，没有安装" })).note.as_deref(), Some("更新包签名不对，没有安装"));
        assert!(of(json!({ "state": "error", "error": "linxiq.dmg does not match the published SHA-256" })).note.unwrap().contains("没有通过检查"));
    }

    #[test]
    #[ignore = "writes images for reviewing the look; set LINXIQ_UI_PREVIEW"]
    fn native_storage_preview() {
        let storage_state = || json!({
            "type": "state",
            "available": true,
            "device": "dev-home",
            "tier": "bridge",
            "canOpen": true,
            "headless": false,
            "platform": "win32",
            "settings": {
                "mode": "cache",
                "root": "C:\\Users\\shu72\\AppData\\Local\\linxiq\\共享存储",
                "defaultRoot": true,
                "storeDir": "D:\\linxiq-storage",
                "cacheBytes": 100u64 * 1024 * 1024 * 1024,
                "lightBytes": 1024u64 * 1024,
                "projects": []
            },
            "stats": { "usedBytes": 18_400_000u64, "objectCount": 14 },
            "plans": [{ "id": "bridge", "quotaBytes": 10u64 * 1024 * 1024 * 1024, "used": 0, "coldDays": 14 }],
            "items": [
                { "path": "设计稿/首页.fig", "size": 18_400_000u64, "rev": 2, "pin": [], "replicas": ["dev-home"] }
            ],
            "nodes": [
                { "device": "dev-home", "name": "HOME-PC", "platform": "win32", "headless": false, "online": true, "mode": "cache", "storeDir": "D:\\linxiq-storage", "usedBytes": 18_400_000u64, "cacheBytes": 100u64 * 1024 * 1024 * 1024, "projects": [] },
                { "device": "dev-mac", "name": "MacBook Pro", "platform": "darwin", "headless": false, "online": true, "mode": "cache", "root": "/Users/me/Library/Application Support/linxiq/共享存储", "usedBytes": 124_000_000u64, "cacheBytes": 20u64 * 1024 * 1024 * 1024, "projects": [] },
                { "device": "dev-linux", "name": "aliyun-gpu-01", "platform": "linux", "headless": true, "online": true, "mode": "on-demand", "usedBytes": 0, "cacheBytes": 0, "projects": [] }
            ]
        });
        let setup = |desktop: &mut Desktop| {
            desktop.state["services"] = json!(true);
            desktop.state["storageAvailable"] = json!(true);
            desktop.storage.line(storage_state());
        };
        render_with("storage-overview", "storage", false, egui::vec2(760.0, 560.0), setup);
        render_with("storage-edit", "storage", false, egui::vec2(760.0, 680.0), |desktop| {
            setup(desktop);
            desktop.storage.preview_edit_self();
        });
    }

    #[test]
    #[ignore = "writes images for reviewing the look; set LINXIQ_UI_PREVIEW"]
    fn native_plugins_preview() {
        for (mode, w, h, dark) in [
            ("install", 760., 480., false),
            ("library", 760., 480., false),
            ("settings", 860., 900., false),
            ("update", 760., 620., false),
            ("update", 560., 620., true),
            ("install", 560., 440., true),
            ("library", 560., 440., true),
            ("settings", 560., 760., true),
        ] {
            render_with(&format!("settings-{mode}"),"plugins",dark,egui::vec2(w,h), |desktop| {
                desktop.state["plugins"] = json!(true);
                desktop.plugins.preview(mode);
            });
        }
        render_with("devices-home","devices",false,egui::vec2(560.,400.),|desktop|{
            desktop.state["plugins"]=json!(true);
            desktop.state["status"]["assist"]=json!({"available":true,"code":"123 456 789"});
        });
    }

    #[test]
    #[ignore = "writes images for reviewing the look; set LINXIQ_UI_PREVIEW"]
    fn ui_preview() {
        for dark in [false, true] {
            for page in ["devices", "account", "clients", "organizations", "invites", "access", "general", "about"] {
                render(page, page, dark, 480.0);
            }
            render("ssh", "ssh", dark, 900.0);
            render_with("add", "add", dark, egui::vec2(760.0, 640.0), |desktop| desktop.add.preview(false, false));
            render_with("add-narrow", "add", dark, egui::vec2(560.0, 760.0), |desktop| desktop.add.preview(false, false));
            render_with("add-agents", "add", dark, egui::vec2(760.0, 560.0), |desktop| desktop.add.preview(true, true));
            render_with("add-desktop", "add", dark, egui::vec2(760.0, 560.0), |desktop| desktop.add.preview(false, true));
            // 软件更新: each state the updater can be in.
            for (name, update) in [
                ("current", json!({ "state": "current" })),
                ("available", json!({ "state": "available", "version": "0.10.23-rc.37" })),
                ("downloading", json!({ "state": "downloading", "version": "0.10.23-rc.37", "received": 37_000_000, "total": 86_000_000 })),
                ("waiting", json!({ "state": "waiting", "version": "0.10.23-rc.37" })),
                ("installing", json!({ "state": "installing", "version": "0.10.23-rc.37" })),
                ("error", json!({ "state": "error", "error": "fetch failed" })),
            ] {
                render_with(&format!("about-{name}"), "about", dark, egui::vec2(760.0, 320.0), |desktop| desktop.state["status"]["update"] = update.clone());
            }
            render_clicking("about-confirm", "about", dark, egui::vec2(760.0, 320.0), |desktop| desktop.state["status"]["update"] = json!({ "state": "waiting", "version": "0.10.23-rc.37" }), Some("立即更新"));
            render_with("about-narrow", "about", dark, egui::vec2(560.0, 320.0), |desktop| desktop.state["status"]["update"] = json!({ "state": "error", "error": "更新包签名不对，没有安装（release.json 没有有效的发布签名）" }));
            // Signed out: the login page, remote commands and files ticked.
            render_with("account-signin", "account", dark, egui::vec2(760.0, 640.0), |desktop| {
                desktop.account.line(json!({ "type": "init", "signedIn": false, "server": "https://remote.example.test", "name": "TOWER-PC",
                    "methods": { "passwordReset": true } }));
            });
            render("assist-tall", "assist", dark, 1300.0);
            render_with("assist-narrow", "assist", dark, egui::vec2(560.0, 1300.0), |_| {});
            // Helping others: a computer assisted now, an invite for this account, and this computer's own code.
            let hour = 3_600_000u64;
            let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64;
            let assisting = move |desktop: &mut Desktop| {
                desktop.state["status"]["assist"] = json!({ "available": true, "code": "482 913 576", "enabled": true, "sessions": 0 });
                desktop.state["devices"].as_array_mut().unwrap().insert(0, json!({ "deviceId": "mom", "name": "妈妈的笔记本", "platform": "win32", "online": true,
                    "assist": { "grantId": "g", "permissions": { "mode": "control", "files": true }, "endsAt": now + 100 * 60_000 } }));
                desktop.state["assistIncoming"] = json!([{ "inviteId": "x", "hostName": "OFFICE-PC", "from": "second@example.test", "online": true,
                    "permissions": { "mode": "control", "files": true, "commands": true, "agents": true }, "redeemBy": now + hour, "sessionMinutes": 60 }]);
            };
            render_with("devices-assist", "devices", dark, egui::vec2(760.0, 640.0), assisting);
            render_clicking("devices-connect", "devices", dark, egui::vec2(760.0, 480.0), assisting, Some("连接协助"));
            render_with("devices-assist-narrow", "devices", dark, egui::vec2(560.0, 640.0), assisting);
            // Signed in to no account: a guest, who can still help and be helped.
            render_with("devices-guest", "devices", dark, egui::vec2(760.0, 480.0), |desktop| {
                desktop.state["status"] = json!({ "name": "TOWER-PC", "configured": false, "guest": true, "online": true,
                    "assist": { "available": true, "code": "482 913 576", "enabled": true, "sessions": 0 } });
                desktop.state["devices"] = json!([]);
            });
            for page in ["clients", "organizations", "browsers", "agents", "conventions", "flows"] {
                render(&format!("{page}-tall"), page, dark, 900.0);
            }
            // 服务 on the home page: cards, sharing open on one, the publish form.
            render_with("workbench", "workbench", dark, egui::vec2(1000.0, 1000.0), |_| {});
            render_with("workbench-share", "workbench", dark, egui::vec2(1000.0, 1100.0), |desktop| desktop.services.preview_open("s1", true));
            render_with("workbench-narrow", "workbench", dark, egui::vec2(560.0, 1200.0), |_| {});
            render_with("vault-off", "vault", dark, egui::vec2(820.0, 520.0), |desktop| desktop.vault.line(json!({ "type": "state", "state": "off", "canEnable": true })));
            render_with("vault-locked", "vault", dark, egui::vec2(820.0, 520.0), |desktop| { desktop.vault.line(json!({ "type": "state", "state": "locked", "error": "打不开：密码或救援码不对" })); desktop.vault.preview_rescue() });
            render_with("vault-open", "vault", dark, egui::vec2(820.0, 2500.0), |_| {});
            render_with("vault-rotate", "vault", dark, egui::vec2(820.0, 900.0), |desktop| desktop.vault.line(json!({ "type": "state", "state": "open", "items": 2, "passwordLock": true,
                "rotation": { "removed": 1, "recipients": ["DESK-PC", "TOWER-PC"], "refused": [{ "name": "MacBook", "why": "removed" }, { "name": "未知电脑 7f3a90c2", "why": "unverified" }] }, "passkeys": [] })));
            render_with("vault-off-closed", "vault", dark, egui::vec2(820.0, 420.0), |desktop| desktop.vault.line(json!({ "type": "state", "state": "off", "canEnable": false, "closedUnverified": true })));
            render_with("vault-locked-asked", "vault", dark, egui::vec2(820.0, 640.0), |desktop| desktop.vault.line(json!({ "type": "state", "state": "locked", "asked": { "code": "482 913", "at": 0 }, "myCode": "771 024" })));
            render_with("vault-locked-passkey", "vault", dark, egui::vec2(820.0, 560.0), |desktop| desktop.vault.line(json!({ "type": "state", "state": "locked", "passkeys": [{ "id": "Xk3pQ9zL" }] })));
            render_with("conventions-edit", "conventions", dark, egui::vec2(820.0, 900.0), |desktop| desktop.conventions.preview_edit("a2", "小红书依依号 → TOWER-PC/Agent·小红书，发布前先给我看一眼"));
            render_with("workbench-mcp", "workbench", dark, egui::vec2(1000.0, 1100.0), |desktop| desktop.services.preview_command());
            render_with("agents-nokey", "agents", dark, egui::vec2(760.0, 1300.0), |desktop| {
                let mut state = panel("agents");
                state["jev"] = json!({ "enabled": false, "choice": null, "reason": "no-key", "key": null,
                    "proxy": { "mode": "custom", "url": "http://10.0.0.2:3128", "source": "custom" },
                    "help": { "env": "setx JEV_API_KEY \"<你的 Jev API key>\"" } });
                desktop.agents.line(state);
            });
            render_with("agents-region", "agents", dark, egui::vec2(760.0, 1300.0), |desktop| {
                let mut state = panel("agents");
                state["jev"]["enabled"] = json!(false);
                state["jev"]["reason"] = json!("check-failed");
                state["jev"]["check"] = json!({ "ok": false, "at": "2026-12-05T09:18:34Z", "error": "Jev API returned HTTP 451; no action was executed", "failure": "region" });
                state["jev"]["proxy"] = json!({ "mode": "none", "url": null, "source": null });
                desktop.agents.line(state);
            });
            render_with("clients-share", "clients", dark, egui::vec2(760.0, 900.0), |desktop| desktop.manage.preview_share("home", "org"));
            // The window's smallest size.
            for page in ["clients", "organizations", "invites", "browsers", "agents"] {
                render_with(&format!("{page}-narrow"), page, dark, egui::vec2(560.0, 900.0), |_| {});
            }
        }
    }
}
