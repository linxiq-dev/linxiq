//! The native device list and remote-desktop launcher window. Management & settings live in the unified React WebUI.
use crate::gfx::{self, Blank, Gfx};
use crate::panel_style::{self as panel, ends, line, rights, text, ActionTone, Icon, Palette};
use crate::stream::emit;
use crate::{read_stdin, winit, Event};
use egui::{Align, Button, Layout, RichText, Ui};
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Instant;
use winit::application::ApplicationHandler;
use winit::dpi::LogicalSize;
use winit::event::{StartCause, WindowEvent};
use winit::event_loop::{ActiveEventLoop, ControlFlow, EventLoopProxy};
use winit::window::{Theme, Window, WindowId};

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
    query: String,
    remove_target: Option<String>,
    replace_target: Option<String>,
    replace_request: Option<u64>,
    offline_expanded: bool,
    row: usize,
    serial: u64,
    pending: Option<u64>,
    error: Option<String>,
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
            query: String::new(),
            remove_target: None,
            replace_target: None,
            replace_request: None,
            offline_expanded: false,
            row: 0,
            serial: 0,
            pending: None,
            error: None,
            assist_code: String::new(),
            assist_password: String::new(),
            connect_open: false,
            connect_done: false,
            appearance: Appearance::load(),
            wake_at: None,
        }
    }

    fn open_webui(&self) {
        emit(json!({ "type": "action", "action": "open-webui" }));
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

    // Mailbox approval can take minutes; it must not block local stop, disconnect or device actions.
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

    fn line(&mut self, message: Value) {
        match message["type"].as_str() {
            Some("focus") => {
                if let Some(gfx) = &self.gfx {
                    gfx.window.set_minimized(false);
                    gfx.window.focus_window();
                }
            }
            Some("state") => {
                if self.state["accessScope"] != message["accessScope"] {
                    self.replace_target = None;
                    self.replace_request = None;
                }
                self.state = message;
            }
            Some("result") if self.replace_request.is_some() && message["id"].as_u64() == self.replace_request => {
                self.replace_request = None;
                self.error = message["error"].as_str().map(str::to_owned);
            }
            Some("result") if self.pending.is_some() && message["id"].as_u64() == self.pending => {
                self.pending = None;
                self.error = message["error"].as_str().map(str::to_owned);
                if self.error.is_none() && message["action"].as_str() == Some("assist-connect") {
                    self.assist_code.clear();
                    self.assist_password.clear();
                    self.connect_done = true;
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
        egui::Frame::new()
            .inner_margin(egui::Margin::symmetric(24, 18))
            .show(ui, |ui| self.devices(ui));
    }

    /// While another person or an Agent controls this desktop, no local actions are shown here.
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
                            RichText::new("远程控制期间，管理界面和其他设置暂时隐藏。请由本人在这台电脑上接管或结束远控，再打开设置。")
                                .color(colors.muted)
                                .size(14.0),
                        )
                        .wrap(),
                    );
                });
        });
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
                ui.label(RichText::new("我的设备").color(colors.ink).size(24.0).strong());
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
                    if panel::device_action(ui, Icon::Settings, "打开设置", ActionTone::Secondary, true).clicked() {
                        self.open_webui();
                    }
                    if assist {
                        self.connect_button(ui);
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
                    self.open_webui();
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
        // The account's own computers, then those shared with it through a team/organization.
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
                        self.open_webui();
                    }
                });
            },
        );
    }

    /// Computers other accounts share with this one through a team/organization.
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
                                let rights_label = if can_control(peer) { "可控制" } else { "仅查看" };
                                let ends_label = ends(peer["assist"]["endsAt"].as_u64());
                                ui.add(egui::Label::new(RichText::new(format!("· {rights_label} · {ends_label}")).weak().size(12.0)).truncate());
                            } else if peer["organizationShare"].is_object() {
                                let rights_label = if can_control(peer) {
                                    "· 可控制"
                                } else {
                                    "· 仅查看"
                                };
                                ui.label(RichText::new(rights_label).weak().size(12.0));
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
                    ui.label(RichText::new(format!("{from} 邀请你协助 · {} · 最长 {} 分钟", rights(&invite["permissions"]),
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
fn system(peer: &Value) -> &str {
    match text(peer, "platform") {
        "win32" => "Windows",
        "darwin" => "macOS",
        "linux" => "Linux",
        name => name,
    }
}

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
                let repaint = gfx.render(&mut Blank, |ui| self.draw(ui));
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
            (Appearance::System, Some(egui::Theme::Dark), egui::Theme::Dark),
            (Appearance::System, Some(egui::Theme::Light), egui::Theme::Light),
            (Appearance::Light, Some(egui::Theme::Dark), egui::Theme::Light),
            (Appearance::Dark, Some(egui::Theme::Light), egui::Theme::Dark),
            (Appearance::System, Some(egui::Theme::Light), egui::Theme::Light),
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

    fn text_present(output: &egui::FullOutput, wanted: &str) -> bool {
        output.shapes.iter().any(|clipped| {
            matches!(&clipped.shape, egui::epaint::Shape::Text(text)
                if text.galley.text() == wanted && clipped.clip_rect.contains(text.pos))
        })
    }

    #[test]
    fn device_search_and_open_settings_are_visible_beside_heading() {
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
        assert!(text_present(&output, "打开设置"));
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
        assert!(y("还没有其他设备").is_none());
    }

    #[test]
    fn resume_from_notice_turns_pausing_off() {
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
        if cfg!(target_os = "macos") && (!native_recording() || !native_input()) {
            assert!(text_present(&output, "去设置查看"));
        } else {
            assert!(!text_present(&output, "去设置查看"));
        }

        desktop.state["status"]["paused"] = json!(true);
        let paused = draw_at_minimum_width(&mut desktop);
        assert!(text_present(&paused, "恢复接入"));
        assert!(paused.shapes.iter().any(|clipped| match &clipped.shape {
            egui::epaint::Shape::Text(text) => text.galley.text().contains("已暂停接入"),
            _ => false,
        }));
    }

    #[test]
    fn device_page_reconnecting_shows_a_way_to_settings() {
        let mut desktop = Desktop::model();
        desktop.state = json!({ "type": "state", "devices": [], "status": { "configured": true, "online": false, "account": "A" } });
        let output = draw_at_minimum_width(&mut desktop);
        assert!(output.shapes.iter().any(|clipped| match &clipped.shape {
            egui::epaint::Shape::Text(text) => text.galley.text().contains("连接异常"),
            _ => false,
        }));
        assert!(text_present(&output, "去设置查看"));
    }
}
