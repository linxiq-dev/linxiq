//! The account inside the device panel (products/linxiq-computer/account-manage.js): its devices with the clients
//! signed in on each, organizations, signup invites and 安全增强. A change a Server wants the account session for asks
//! for the account password here, then runs.
use crate::panel_style::{self as panel, ActionTone, Icon, Palette, Tone};
use crate::stream::emit;
use egui::{Align, Color32, Layout, RichText, Ui};
use serde_json::{json, Value};
use std::time::{SystemTime, UNIX_EPOCH};


/// An open share form: which computer, to which organization, with what rights.
struct Share {
    device: String,
    organization: String,
    control: bool,
    files: bool,
    commands: bool,
    agents: bool,
}

/// 权限: an Agent's narrowing being edited — which computers (all, or these) and what it may do there.
struct Narrow {
    agent: String,
    all: bool,
    devices: Vec<String>,
    abilities: Vec<String>,
}

/// What an Agent may do on a computer (agent-scopes.js), in the order shown.
const ABILITIES: [(&str, &str); 5] = [("control", "操作桌面"), ("command", "执行命令"), ("files", "读写文件"), ("browser", "操作浏览器"), ("services", "管理和调用服务")];

pub struct Manage {
    tab: &'static str,
    state: Option<Value>,
    password: String,
    approval_password: String,
    recovery_code: String,
    device_code: String,
    /// The account's email, asked with the password on a computer that does not know it.
    account: String,
    name: String,
    code: String,
    email: String,
    days: u32,
    /// The client, invite or organization a second click confirms (退出登录、作废、退出组织).
    confirm: Option<String>,
    share: Option<Share>,
    narrow: Option<Narrow>,
    /// A page to go to (共享到组织 with no organization yet → 组织; this computer's 退出登录 → 账户), taken by the window.
    pub goto: Option<&'static str>,
}

impl Manage {
    pub fn new(tab: &'static str) -> Self {
        Self { tab, state: None, password: String::new(), approval_password: String::new(), recovery_code: String::new(),
            device_code: String::new(), account: String::new(), name: String::new(), code: String::new(), email: String::new(), days: 7, confirm: None, share: None, narrow: None, goto: None }
    }

    pub fn line(&mut self, message: Value) {
        if message["type"] == "state" {
            self.state = Some(message);
        }
    }

    fn send(&self, data: Value) {
        emit(json!({ "type": "panel-action", "tab": self.tab, "data": data }));
    }

    pub fn draw(&mut self, ui: &mut Ui) {
        let Some(state) = self.state.clone() else {
            ui.add_space(12.0);
            ui.spinner();
            return;
        };
        ui.push_id(("manage", self.tab), |ui| {
            let busy = state["busy"].is_string();
            feedback(ui, &state);
            if state["password"].is_object() {
                self.password_prompt(ui, busy, state["password"]["email"] == true);
            }
            match self.tab {
                "clients" => self.clients(ui, &state, busy),
                "organizations" => self.organizations(ui, &state, busy),
                "security" => self.security(ui, &state, busy),
                "permissions" => self.permissions(ui, &state, busy),
                _ => self.invites(ui, &state, busy),
            }
            ui.add_space(16.0);
        });
    }

    /// A summary on the left, 刷新 on the right: the first line of each page.
    fn heading(&self, ui: &mut Ui, summary: &str, busy: bool) {
        line(ui, 30.0, |ui| {
            ui.label(RichText::new(summary).weak().size(13.0));
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                if panel::link_action(ui, "刷新", ActionTone::Secondary, !busy).clicked() {
                    self.send(json!({ "type": "refresh" }));
                }
            });
        });
        ui.add_space(4.0);
    }

    fn password_prompt(&mut self, ui: &mut Ui, busy: bool, email: bool) {
        let colors = Palette::get(ui);
        panel::card(ui, true, |ui| {
            ui.horizontal(|ui| {
                let (rect, _) = ui.allocate_exact_size(egui::vec2(20.0, 20.0), egui::Sense::hover());
                panel::paint_icon(ui, Icon::Shield, rect.center(), colors.accent);
                ui.label(RichText::new("确认账号密码").color(colors.ink).size(15.0).strong());
            });
            ui.add_space(4.0);
            if email {
                panel::field(ui, &mut self.account, "账号邮箱", fit(ui, 0.0, 260.0), false, !busy);
            }
            ui.horizontal(|ui| {
                let field = panel::field(ui, &mut self.password, "账号密码", fit(ui, 180.0, 260.0), true, !busy);
                let enter = field.lost_focus() && ui.input(|input| input.key_pressed(egui::Key::Enter));
                let ready = !self.password.is_empty() && (!email || !self.account.trim().is_empty());
                if (panel::device_action(ui, Icon::Shield, "确认", ActionTone::Primary, !busy && ready).clicked() || enter) && ready {
                    let password = std::mem::take(&mut self.password);
                    self.send(json!({ "type": "unlock", "password": password, "email": self.account.trim() }));
                }
                if panel::link_action(ui, "取消", ActionTone::Secondary, !busy).clicked() {
                    self.password.clear();
                    self.send(json!({ "type": "cancel" }));
                }
            });
        });
        ui.add_space(10.0);
    }

    /// The account's devices, each a card with the clients signed in on it and its organization sharing.
    fn clients(&mut self, ui: &mut Ui, state: &Value, busy: bool) {
        let colors = Palette::get(ui);
        let devices = state["devices"].as_array().cloned().unwrap_or_default();
        let organizations = state["organizations"].as_array().cloned().unwrap_or_default();
        let choices: Vec<(String, String)> = organizations.iter().map(|org| (text(org, "id").to_owned(), text(org, "name").to_owned())).collect();
        self.heading(ui, &format!("{} 台设备 · {} 个客户端", state["deviceCount"].as_u64().unwrap_or(0), state["clientCount"].as_u64().unwrap_or(0)), busy);
        self.admit(ui, busy);
        if devices.is_empty() {
            ui.label(RichText::new("账号里还没有设备。").weak());
        }
        for device in &devices {
            panel::card(ui, false, |ui| {
                // The device: its tile, name and presence, as in the device list.
                ui.horizontal(|ui| {
                    let laptop = text(device, "platform") == "macOS";
                    panel::tile(ui, if laptop { Icon::Laptop } else { Icon::Computer }, device["self"] == true);
                    ui.vertical(|ui| {
                        ui.spacing_mut().item_spacing.y = 2.0;
                        ui.horizontal(|ui| {
                            ui.label(RichText::new(text(device, "name")).color(colors.ink).size(15.0).strong());
                            if device["self"] == true {
                                panel::chip(ui, "本机", Tone::Accent);
                            }
                        });
                        ui.horizontal(|ui| {
                            ui.spacing_mut().item_spacing.x = 5.0;
                            ui.label(RichText::new(text(device, "platform")).weak().size(12.0));
                            panel::presence(ui, device["online"] == true, &offline(device["lastSeenAt"].as_u64()));
                            let count = device["clients"].as_array().map_or(0, Vec::len);
                            ui.label(RichText::new(format!("· {count} 个客户端")).weak().size(12.0));
                        });
                        // What the computer reported it is: system, model, processor, memory.
                        if let Some(system) = device["system"].as_str() {
                            ui.label(RichText::new(system).weak().size(12.0));
                        }
                    });
                });
                ui.add_space(6.0);
                for client in device["clients"].as_array().into_iter().flatten() {
                    self.client_row(ui, client, busy);
                }
                if let Some(share) = device["share"].as_object() {
                    let device_id = share.get("deviceId").and_then(Value::as_str).unwrap_or("").to_owned();
                    let grants = share.get("organizations").and_then(Value::as_array).cloned().unwrap_or_default();
                    divider(ui);
                    line(ui, 32.0, |ui| {
                        ui.add_space(42.0);
                        ui.label(RichText::new("组织共享").weak().size(12.0));
                        if grants.is_empty() {
                            panel::chip(ui, "未共享", Tone::Neutral);
                        }
                        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                            let open = self.share.as_ref().is_some_and(|open| open.device == device_id);
                            if organizations.is_empty() {
                                if panel::link_action(ui, "共享到组织", ActionTone::Primary, !busy).clicked() {
                                    self.goto = Some("organizations");
                                }
                            } else if !open {
                                let label = if grants.is_empty() { "共享到组织" } else { "管理共享" };
                                if panel::link_action(ui, label, ActionTone::Primary, !busy).clicked() {
                                    let first = grants.first().map(|grant| text(grant, "organizationId").to_owned())
                                        .unwrap_or_else(|| choices.first().map(|(id, _)| id.clone()).unwrap_or_default());
                                    self.open_share(&device_id, &first, &grants);
                                }
                            }
                        });
                    });
                    if !grants.is_empty() {
                        ui.horizontal_wrapped(|ui| {
                            ui.add_space(42.0);
                            for grant in &grants {
                                panel::chip(ui, &format!("{} · {}", text(grant, "organizationName"), mode(&grant["permissions"])), Tone::Accent)
                                    .on_hover_text(rights(&grant["permissions"]));
                            }
                        });
                        ui.add_space(4.0);
                    }
                    self.share_form(ui, &device_id, &grants, &choices, busy);
                }
            });
            ui.add_space(10.0);
        }
    }

    /// 批准新设备: the code a new computer or server shows while it signs in (`linxiq login`).
    fn admit(&mut self, ui: &mut Ui, busy: bool) {
        ui.horizontal_wrapped(|ui| {
            panel::field(ui, &mut self.device_code, "新设备显示的确认码", 170.0, false, !busy);
            if panel::link_action(ui, "批准设备加入", ActionTone::Primary, !busy && !self.device_code.trim().is_empty()).clicked() {
                let code = std::mem::take(&mut self.device_code);
                self.send(json!({ "type": "admitDevice", "code": code }));
            }
        });
        ui.add_space(8.0);
    }

    /// 安全增强: off by default. On, changes that widen access need Windows Hello or Touch ID on a registered computer;
    /// turning something off, revoking or removing never does.
    fn security(&mut self, ui: &mut Ui, state: &Value, busy: bool) {
        let colors = Palette::get(ui);
        // 用触控 ID / 用 Windows Hello, a space after the Latin letters (要用触控 ID 确认).
        let hello = if cfg!(target_os = "macos") { "用触控 ID " } else { "用 Windows Hello " };
        // Since 2026-12-13 no approval keys (the Server says retired): steps are allowed on the account with a click.
        if state["retired"] == true {
            panel::card(ui, false, |ui| {
                ui.horizontal(|ui| {
                    let (rect, _) = ui.allocate_exact_size(egui::vec2(20.0, 20.0), egui::Sense::hover());
                    panel::paint_icon(ui, Icon::Lock, rect.center(), colors.muted);
                    ui.label(RichText::new("本人确认").color(colors.ink).size(15.0).strong());
                });
                ui.add_space(4.0);
                ui.label(RichText::new("要你本人确认的事（Agent 改账号记事本、远程协助、每条远程命令等）会推到你的账号上：在这里的「权限」、其他电脑的灵栖或网页上点“同意”就行，不用触控 ID 或 Windows Hello。").weak());
                ui.add_space(4.0);
                ui.label(RichText::new("以后接入灵栖 App，可以直接在手机上一键确认。").weak().size(12.0));
            });
            return;
        }
        if state["supported"] != true {
            panel::card(ui, false, |ui| {
                ui.label("安全增强要在 Mac 或 Windows 上的灵栖里打开和使用。");
            });
            return;
        }
        let enabled = state["enabled"] == true;
        let key = &state["key"];
        let registered = key["registered"] == true;
        panel::card(ui, enabled, |ui| {
            ui.horizontal(|ui| {
                let (rect, _) = ui.allocate_exact_size(egui::vec2(20.0, 20.0), egui::Sense::hover());
                panel::paint_icon(ui, Icon::Lock, rect.center(), if enabled { colors.accent } else { colors.muted });
                ui.label(RichText::new("安全增强").color(colors.ink).size(15.0).strong());
                panel::chip(ui, if enabled { "已打开" } else { "未打开" }, if enabled { Tone::Success } else { Tone::Neutral });
            });
            ui.add_space(4.0);
            ui.label(RichText::new(format!("{}开启终端、文件、分享和新设备等操作要{hello}确认。", if enabled { "" } else { "打开后，" })).weak());
            ui.add_space(6.0);
            if !enabled {
                ui.horizontal_wrapped(|ui| {
                    panel::field(ui, &mut self.approval_password, "灵栖账号密码", 180.0, true, !busy);
                    if panel::device_action(ui, Icon::Lock, "打开安全增强", ActionTone::Primary, !busy && !self.approval_password.is_empty()).clicked() {
                        let password = std::mem::take(&mut self.approval_password);
                        self.send(json!({ "type": "enable", "password": password }));
                    }
                });
                return;
            }
            // The computers that confirm.
            let computers = state["computers"].as_array().cloned().unwrap_or_default();
            ui.horizontal_wrapped(|ui| {
                ui.label(RichText::new("确认设备").weak());
                for computer in &computers {
                    let own = computer["deviceId"] == state["self"];
                    panel::chip(ui, &format!("{}{}", text(computer, "name"), if own { "（本机）" } else { "" }), if own { Tone::Accent } else { Tone::Neutral });
                }
                if computers.is_empty() {
                    ui.label(RichText::new("没有在线的确认设备").color(colors.warning));
                }
            });
            if !registered {
                ui.add_space(4.0);
                self.register(ui, key, state["email"].is_string(), busy);
            }
            ui.add_space(6.0);
            ui.horizontal_wrapped(|ui| {
                if self.confirm.as_deref() == Some("disable") {
                    if panel::link_action(ui, "确认关闭", ActionTone::Destructive, !busy).clicked() {
                        self.confirm = None;
                        self.send(json!({ "type": "disable" }));
                    }
                    if panel::link_action(ui, "取消", ActionTone::Secondary, true).clicked() {
                        self.confirm = None;
                    }
                    ui.label(RichText::new(if registered { format!("要{hello}确认") } else { "要在已登记的电脑上批准".to_owned() }).weak());
                } else if panel::link_action(ui, "关闭安全增强", ActionTone::Secondary, !busy).clicked() {
                    self.confirm = Some("disable".into());
                }
            });
        });
        if !enabled || !registered {
            return;
        }
        // Requests this computer confirms: from the web, another computer, an Agent.
        panel::section(ui, "待批准的请求");
        let items = state["items"].as_array().cloned().unwrap_or_default();
        panel::card(ui, false, |ui| {
            if items.is_empty() {
                ui.label(RichText::new("现在没有待批准的请求。").weak());
            }
            for (index, item) in items.iter().enumerate() {
                if index > 0 { divider(ui); }
                ui.label(RichText::new(text(&item["action"], "title")).strong());
                let details: Vec<&str> = item["action"]["details"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
                if !details.is_empty() {
                    ui.label(RichText::new(details.join(" · ")).weak());
                }
                ui.horizontal_wrapped(|ui| {
                    if panel::link_action(ui, &format!("{hello}批准"), ActionTone::Primary, !busy).clicked() {
                        self.send(json!({ "type": "approve", "id": item["id"], "allow": true }));
                    }
                    if panel::link_action(ui, "拒绝", ActionTone::Secondary, !busy).clicked() {
                        self.send(json!({ "type": "approve", "id": item["id"], "allow": false }));
                    }
                });
            }
        });
    }

    /// 登记这台电脑 while 安全增强 is on: a registered computer approves it first, or, with none left, the password
    /// and a code sent to the account's email.
    fn register(&mut self, ui: &mut Ui, key: &Value, can_email: bool, busy: bool) {
        let recovered = key["recoveryApproved"] == true;
        let recover = !recovered && key["canRecover"] == true && can_email;
        let needs_password = !recovered && (key["needsSponsor"] != true || recover);
        ui.label(RichText::new(if recover {
            "已登记的电脑都不在了：用账号密码和邮箱验证码登记这台电脑。"
        } else if key["needsSponsor"] == true {
            "这台电脑还没登记。点「登记这台电脑」后，在已登记的电脑上批准，再点一次。"
        } else {
            "这台电脑还没登记。"
        }).weak());
        if needs_password {
            panel::field(ui, &mut self.approval_password, "灵栖账号密码", 180.0, true, !busy);
        }
        if recover {
            ui.horizontal_wrapped(|ui| {
                panel::field(ui, &mut self.recovery_code, "邮箱验证码", 150.0, false, !busy);
                if panel::link_action(ui, "发送验证码", ActionTone::Secondary, !busy).clicked() {
                    self.send(json!({ "type": "sendRecoveryCode" }));
                }
            });
        }
        let ready = !busy && (!needs_password || !self.approval_password.is_empty()) && (!recover || !self.recovery_code.is_empty());
        if panel::link_action(ui, "登记这台电脑", ActionTone::Primary, ready).clicked() {
            let password = std::mem::take(&mut self.approval_password);
            let code = std::mem::take(&mut self.recovery_code);
            self.send(json!({ "type": "register", "password": password, "recoveryCode": code }));
        }
    }

    /// One client on a device: its kind, presence and version; 退出登录 on the right.
    fn client_row(&mut self, ui: &mut Ui, client: &Value, busy: bool) {
        let colors = Palette::get(ui);
        let id = text(client, "deviceId").to_owned();
        line(ui, 30.0, |ui| {
            ui.add_space(42.0);
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                if client["own"] == true {
                    // This computer's own linxiq signs out where it signed in.
                    if panel::link_action(ui, "退出登录", ActionTone::Secondary, !busy).clicked() {
                        self.goto = Some("account");
                    }
                } else if self.confirm.as_deref() == Some(id.as_str()) {
                    if panel::link_action(ui, "取消", ActionTone::Secondary, true).clicked() {
                        self.confirm = None;
                    }
                    if panel::link_action(ui, "确认退出登录", ActionTone::Destructive, !busy).clicked() {
                        self.confirm = None;
                        self.send(json!({ "type": "signOut", "deviceId": id }));
                    }
                } else if panel::link_action(ui, "退出登录", ActionTone::Secondary, !busy)
                    .on_hover_text("这个客户端会从账号里移除，要在那台电脑上重新登录才能再用").clicked()
                {
                    self.confirm = Some(id.clone());
                }
                ui.with_layout(Layout::left_to_right(Align::Center), |ui| {
                    ui.add(egui::Label::new(RichText::new(text(client, "label")).color(colors.ink).size(14.0)).truncate());
                    ui.spacing_mut().item_spacing.x = 5.0;
                    panel::presence(ui, client["online"] == true, &offline(client["lastSeenAt"].as_u64()));
                    if client["needsSignIn"] == true {
                        panel::chip(ui, "需重新登录", Tone::Warning);
                    }
                    if !text(client, "version").is_empty() {
                        ui.add(egui::Label::new(RichText::new(text(client, "version")).weak().size(12.0)).truncate());
                    }
                });
            });
        });
    }

    /// The share form open, for the look review (desktop.rs ui_preview).
    #[cfg(test)]
    /// For the look previews: an Agent's narrowing open.
    #[cfg(test)]
    pub fn preview_narrow(&mut self, agent: &str) {
        self.narrow = Some(Narrow { agent: agent.to_owned(), all: false, devices: vec!["muse-box".into()], abilities: vec!["control".into(), "services".into()] });
    }

    pub fn preview_share(&mut self, device: &str, organization: &str) {
        self.open_share(device, organization, &[]);
    }

    fn open_share(&mut self, device: &str, organization: &str, grants: &[Value]) {
        let current = grants.iter().find(|grant| grant["organizationId"] == organization).map(|grant| &grant["permissions"]);
        self.share = Some(Share {
            device: device.to_owned(), organization: organization.to_owned(),
            control: current.is_none_or(|p| p["mode"] == "control"),
            files: current.is_some_and(|p| p["files"] == true),
            commands: current.is_some_and(|p| p["commands"] == true),
            agents: current.is_some_and(|p| p["agents"] == true),
        });
    }

    /// The form sharing `device` with one organization, when it is the open one.
    fn share_form(&mut self, ui: &mut Ui, device: &str, grants: &[Value], organizations: &[(String, String)], busy: bool) {
        let Some(open) = self.share.as_mut().filter(|open| open.device == device) else { return };
        let colors = Palette::get(ui);
        let mut send = None;
        let mut close = false;
        ui.add_space(4.0);
        egui::Frame::new().fill(colors.sidebar).corner_radius(8.0).inner_margin(egui::Margin::symmetric(12, 10)).show(ui, |ui| {
            ui.set_width(ui.available_width());
            ui.horizontal(|ui| {
                ui.label(RichText::new("共享到").weak().size(12.0));
                if organizations.len() > 1 {
                    let selected = organizations.iter().find(|(id, _)| *id == open.organization).map_or("选择组织", |(_, name)| name.as_str()).to_owned();
                    egui::ComboBox::from_id_salt(("share-organization", device)).selected_text(selected).show_ui(ui, |ui| {
                        for (id, name) in organizations {
                            ui.selectable_value(&mut open.organization, id.clone(), name);
                        }
                    });
                } else if let Some((_, name)) = organizations.first() {
                    ui.label(RichText::new(name).color(colors.ink).strong());
                }
            });
            ui.horizontal(|ui| {
                ui.label(RichText::new("权限").weak().size(12.0));
                ui.selectable_value(&mut open.control, false, "仅查看");
                ui.selectable_value(&mut open.control, true, "可控制");
                if open.control {
                    ui.add_space(8.0);
                    ui.checkbox(&mut open.files, "读写文件");
                    ui.checkbox(&mut open.commands, "终端");
                    ui.checkbox(&mut open.agents, "Agent 操作");
                }
            });
            ui.add_space(4.0);
            ui.horizontal(|ui| {
                let shared = grants.iter().any(|grant| grant["organizationId"] == open.organization.as_str());
                if panel::device_action(ui, Icon::People, if shared { "保存" } else { "共享" }, ActionTone::Primary, !busy && !open.organization.is_empty()).clicked() {
                    send = Some(json!({ "type": "share", "deviceId": device, "organizationId": open.organization,
                        "permissions": { "mode": if open.control { "control" } else { "view" }, "files": open.files, "commands": open.commands, "agents": open.agents } }));
                    close = true;
                }
                if panel::link_action(ui, "取消", ActionTone::Secondary, true).clicked() {
                    close = true;
                }
                if shared {
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if panel::link_action(ui, "停止共享", ActionTone::Destructive, !busy).clicked() {
                            send = Some(json!({ "type": "share", "share": false, "deviceId": device, "organizationId": open.organization }));
                            close = true;
                        }
                    });
                }
            });
        });
        if close {
            self.share = None;
        }
        if let Some(message) = send {
            self.send(message);
        }
    }

    fn organizations(&mut self, ui: &mut Ui, state: &Value, busy: bool) {
        let colors = Palette::get(ui);
        let organizations = state["organizations"].as_array().cloned().unwrap_or_default();
        self.heading(ui, &format!("已加入 {} 个组织", organizations.len()), busy);
        panel::card(ui, false, |ui| {
            ui.horizontal(|ui| {
                panel::field(ui, &mut self.code, "粘贴组织邀请链接或邀请码", fit(ui, 140.0, 320.0), false, !busy);
                if panel::device_action(ui, Icon::Connect, "加入组织", ActionTone::Primary, !busy && !self.code.trim().is_empty()).clicked() {
                    let code = std::mem::take(&mut self.code);
                    self.send(json!({ "type": "join", "code": code }));
                }
            });
            ui.horizontal(|ui| {
                panel::field(ui, &mut self.name, "新组织名称", fit(ui, 140.0, 320.0), false, !busy);
                if panel::device_action(ui, Icon::People, "创建组织", ActionTone::Secondary, !busy && !self.name.trim().is_empty()).clicked() {
                    let name = std::mem::take(&mut self.name);
                    self.send(json!({ "type": "create", "name": name }));
                }
            });
        });
        if organizations.is_empty() {
            return;
        }
        panel::section(ui, "我的组织");
        let selected = text(state, "selected").to_owned();
        for org in &organizations {
            let id = text(org, "id");
            let chosen = id == selected;
            let width = ui.available_width();
            let (rect, response) = ui.allocate_exact_size(egui::vec2(width, 44.0), egui::Sense::click());
            let fill = if chosen { colors.selected } else if response.hovered() { colors.hover } else { Color32::TRANSPARENT };
            ui.painter().rect_filled(rect, 8.0, fill);
            let mut row = ui.new_child(egui::UiBuilder::new().max_rect(rect.shrink2(egui::vec2(12.0, 0.0))).layout(Layout::left_to_right(Align::Center)));
            panel::paint_icon(&row, Icon::People, rect.left_center() + egui::vec2(22.0, 0.0), if chosen { colors.accent } else { colors.muted });
            row.add_space(26.0);
            row.label(RichText::new(text(org, "name")).color(if chosen { colors.accent } else { colors.ink }).size(14.0).strong());
            panel::chip(&mut row, if org["role"] == "admin" { "管理员" } else { "成员" }, if org["role"] == "admin" { Tone::Accent } else { Tone::Neutral });
            row.label(RichText::new(format!("{} 位成员 · {} 台共享设备", org["memberCount"].as_u64().unwrap_or(0), org["deviceCount"].as_u64().unwrap_or(0))).weak().size(12.0));
            if response.clicked() && !chosen {
                self.share = None;
                self.send(json!({ "type": "select", "id": id }));
            }
        }
        let detail = &state["detail"];
        if !detail.is_object() {
            return;
        }
        ui.add_space(10.0);
        panel::card(ui, false, |ui| {
            line(ui, 32.0, |ui| {
                ui.label(RichText::new(text(detail, "name")).color(colors.ink).size(16.0).strong());
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    let leave = format!("leave:{selected}");
                    if self.confirm.as_deref() == Some(leave.as_str()) {
                        if panel::link_action(ui, "取消", ActionTone::Secondary, true).clicked() {
                            self.confirm = None;
                        }
                        if panel::link_action(ui, "确认退出组织", ActionTone::Destructive, !busy).clicked() {
                            self.confirm = None;
                            self.send(json!({ "type": "leave", "organizationId": selected }));
                        }
                    } else if panel::link_action(ui, "退出组织", ActionTone::Secondary, !busy).on_hover_text("退出后，你共享给此组织的电脑和服务将停止共享").clicked() {
                        self.confirm = Some(leave);
                    }
                });
            });
            panel::section(ui, "成员");
            for member in detail["members"].as_array().into_iter().flatten() {
                line(ui, 30.0, |ui| {
                    ui.label(RichText::new(text(member, "email")).color(colors.ink));
                    if member["role"] == "admin" {
                        panel::chip(ui, "管理员", Tone::Accent);
                    }
                });
            }
            panel::section(ui, "共享的设备");
            let devices = detail["devices"].as_array().cloned().unwrap_or_default();
            if devices.is_empty() {
                ui.label(RichText::new("暂无").weak().size(12.0));
            }
            for device in &devices {
                line(ui, 32.0, |ui| {
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        panel::chip(ui, &mode(&device["permissions"]), Tone::Neutral).on_hover_text(rights(&device["permissions"]));
                        ui.with_layout(Layout::left_to_right(Align::Center), |ui| {
                            ui.add(egui::Label::new(RichText::new(text(device, "name")).color(colors.ink)).truncate());
                            ui.spacing_mut().item_spacing.x = 5.0;
                            panel::presence(ui, device["online"] == true, &offline(device["lastSeenAt"].as_u64()));
                            let owner = if device["mine"] == true { "我共享的".to_owned() } else { text(device, "owner").to_owned() };
                            ui.add(egui::Label::new(RichText::new(format!("· {owner}")).weak().size(12.0)).truncate());
                        });
                    });
                });
            }
            if let Some(services) = detail["services"].as_array().filter(|items| !items.is_empty()) {
                panel::section(ui, "共享的服务");
                for service in services {
                    ui.horizontal_wrapped(|ui| {
                        ui.label(RichText::new(text(service, "name")).color(colors.ink));
                        ui.label(RichText::new(text(service, "owner")).weak().size(12.0));
                        if service["status"] == "paused" {
                            panel::chip(ui, "已暂停", Tone::Neutral);
                        } else if panel::link_action(ui, "打开", ActionTone::Primary, !busy).clicked() {
                            self.send(json!({ "type": "openService", "organizationId": selected, "serviceId": service["id"] }));
                        }
                    });
                }
            }
            panel::section(ui, "我的电脑");
            let organization = (selected.clone(), text(detail, "name").to_owned());
            for computer in state["computers"].as_array().cloned().unwrap_or_default() {
                let device_id = text(&computer, "deviceId").to_owned();
                let grants = computer["organizations"].as_array().cloned().unwrap_or_default();
                let here = grants.iter().find(|grant| grant["organizationId"] == selected.as_str()).cloned();
                line(ui, 32.0, |ui| {
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if self.share.as_ref().is_none_or(|open| open.device != device_id)
                            && panel::link_action(ui, if here.is_some() { "修改" } else { "共享" }, ActionTone::Primary, !busy).clicked()
                        {
                            self.open_share(&device_id, &selected, &grants);
                        }
                        ui.with_layout(Layout::left_to_right(Align::Center), |ui| {
                            ui.add(egui::Label::new(RichText::new(text(&computer, "name")).color(colors.ink)).truncate());
                            if computer["self"] == true {
                                panel::chip(ui, "本机", Tone::Accent);
                            }
                            match &here {
                                Some(grant) => panel::chip(ui, &format!("已共享 · {}", mode(&grant["permissions"])), Tone::Success).on_hover_text(rights(&grant["permissions"])),
                                None => panel::chip(ui, "未共享", Tone::Neutral),
                            };
                        });
                    });
                });
                self.share_form(ui, &device_id, &grants, std::slice::from_ref(&organization), busy);
            }
            if detail["role"] == "admin" {
                panel::section(ui, "邀请成员");
                ui.horizontal(|ui| {
                    panel::field(ui, &mut self.email, "限定对方邮箱（可选）", fit(ui, 170.0, 280.0), false, !busy);
                    if panel::device_action(ui, Icon::Connect, "生成邀请链接", ActionTone::Primary, !busy).clicked() {
                        let email = std::mem::take(&mut self.email);
                        self.send(json!({ "type": "invite", "organizationId": selected, "email": email }));
                    }
                });
                let link = &state["link"];
                if link["organizationId"] == selected.as_str() {
                    ui.add_space(4.0);
                    egui::Frame::new().fill(colors.sidebar).corner_radius(8.0).inner_margin(egui::Margin::symmetric(10, 8)).show(ui, |ui| {
                        ui.set_width(ui.available_width());
                        line(ui, 26.0, |ui| {
                            ui.add(egui::Label::new(RichText::new(text(link, "url")).monospace().size(12.0)).truncate());
                            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                panel::copy_action(ui, "复制", text(link, "url"), 13.0, colors.accent);
                            });
                        });
                    });
                    ui.label(RichText::new(until(link["expiresAt"].as_u64())).weak().size(12.0));
                }
            }
        });
    }

    fn invites(&mut self, ui: &mut Ui, state: &Value, busy: bool) {
        let colors = Palette::get(ui);
        let invites = state["invites"].as_array().cloned().unwrap_or_default();
        let limit = state["limit"].as_u64();
        let full = limit.is_some_and(|limit| invites.len() as u64 >= limit);
        let count = match limit {
            Some(limit) => format!("未使用的邀请 {} / {limit}", invites.len()),
            None => format!("未使用的邀请 {} 个", invites.len()),
        };
        self.heading(ui, &count, busy);
        panel::card(ui, false, |ui| {
            ui.horizontal(|ui| {
                panel::field(ui, &mut self.email, "限定邮箱（可选）", fit(ui, 250.0, 260.0), false, !busy && !full);
                ui.label(RichText::new("有效").weak().size(12.0));
                ui.add_enabled(!busy && !full, egui::DragValue::new(&mut self.days).range(1..=30).suffix(" 天"));
                if panel::device_action(ui, Icon::Ticket, "生成邀请码", ActionTone::Primary, !busy && !full).clicked() {
                    let email = std::mem::take(&mut self.email);
                    self.send(json!({ "type": "create", "email": email, "days": self.days }));
                }
            });
            if full {
                ui.label(RichText::new(format!("已有 {} 个未使用的邀请码，作废一个后才能再生成", limit.unwrap_or(0))).color(colors.warning).size(12.0));
            }
        });
        let issued = &state["issued"];
        if issued.is_object() {
            ui.add_space(10.0);
            panel::card(ui, true, |ui| {
                line(ui, 34.0, |ui| {
                    ui.label(RichText::new(text(issued, "code")).monospace().size(20.0).strong().color(colors.ink));
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        panel::copy_action(ui, "复制", text(issued, "code"), 13.0, colors.accent);
                    });
                });
                line(ui, 28.0, |ui| {
                    let only = issued["email"].as_str().map(|email| format!(" · 仅 {email}")).unwrap_or_default();
                    ui.label(RichText::new(format!("{}{only} · 只显示这一次", until(issued["expiresAt"].as_u64()))).weak().size(12.0));
                    if let Some(url) = state["signupUrl"].as_str() {
                        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                            panel::copy_action(ui, "复制注册链接", url, 12.0, colors.muted).on_hover_text(url);
                        });
                    }
                });
            });
        }
        if invites.is_empty() { return }
        panel::section(ui, "我发出的邀请");
        for invite in &invites {
            let id = text(invite, "inviteId").to_owned();
            let row = ui.allocate_ui_with_layout(egui::vec2(ui.available_width(), 40.0), Layout::left_to_right(Align::Center), |ui| {
                ui.set_min_height(40.0);
                let (rect, _) = ui.allocate_exact_size(egui::vec2(20.0, 20.0), egui::Sense::hover());
                panel::paint_icon(ui, Icon::Ticket, rect.center(), colors.muted);
                ui.label(RichText::new(invite["email"].as_str().unwrap_or("不限邮箱")).color(colors.ink));
                ui.label(RichText::new(until(invite["expiresAt"].as_u64())).weak().size(12.0));
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if self.confirm.as_deref() == Some(id.as_str()) {
                        if panel::link_action(ui, "取消", ActionTone::Secondary, true).clicked() {
                            self.confirm = None;
                        }
                        if panel::link_action(ui, "确认作废", ActionTone::Destructive, !busy).clicked() {
                            self.confirm = None;
                            self.send(json!({ "type": "withdraw", "inviteId": id }));
                        }
                    } else if panel::link_action(ui, "作废", ActionTone::Secondary, !busy).clicked() {
                        self.confirm = Some(id.clone());
                    }
                });
            });
            ui.painter().hline(row.response.rect.x_range(), row.response.rect.bottom(), egui::Stroke::new(1.0, colors.line));
        }
    }
}

/// The page's own message: what it is doing, what went wrong, what was done.
impl Manage {
    /// 权限: who has what in the account, each to stop or narrow at once (account-manage.js permissions).
    fn permissions(&mut self, ui: &mut Ui, state: &Value, busy: bool) {
        let colors = Palette::get(ui);
        let list = |key: &str| state[key].as_array().cloned().unwrap_or_default();
        let (agents, connectors, shared, suspended, computers, activity) = (list("agents"), list("connectors"), list("shared"), list("suspended"), list("computers"), list("activity"));
        self.heading(ui, &format!("{} 个 Agent · {} 个云端连接器 · {} 个分享出去的服务 · {} 项已停用", agents.len(), connectors.len(), shared.len(), suspended.len()), busy);

        // Steps a computer holds for the person (confirm.js): answered here with one click.
        let waiting = list("waiting");
        if !waiting.is_empty() {
            section(ui, "等你确认");
            for item in &waiting {
                let id = text(item, "id").to_owned();
                panel::card(ui, true, |ui| {
                    ui.horizontal_wrapped(|ui| {
                        ui.label(RichText::new(text(item, "title")).color(colors.ink).strong());
                        panel::chip(ui, text(item, "device"), Tone::Accent);
                        ui.label(RichText::new(until(item["expiresAt"].as_u64()).replace("过期", "前要答复")).weak().size(12.0));
                    });
                    for detail in item["details"].as_array().into_iter().flatten().filter_map(Value::as_str) {
                        ui.label(RichText::new(detail).weak().size(12.5));
                    }
                    ui.horizontal(|ui| {
                        if panel::device_action(ui, Icon::Check, "同意", ActionTone::Primary, !busy).clicked() {
                            self.send(json!({ "type": "answer", "id": id, "allow": true }));
                        }
                        if panel::link_action(ui, "拒绝", ActionTone::Destructive, !busy).clicked() {
                            self.send(json!({ "type": "answer", "id": id, "allow": false }));
                        }
                    });
                });
                ui.add_space(6.0);
            }
        }

        section(ui, "安全策略");
        panel::card(ui, false, |ui| {
            ui.horizontal_wrapped(|ui| {
                ui.label("预设");
                for (key, label) in [("recommended", "推荐"), ("strict", "严格"), ("relaxed", "宽松")] {
                    let selected = state["policy"]["preset"] == key;
                    if ui.add_enabled_ui(!busy, |ui| ui.selectable_label(selected, label)).inner.clicked() && !selected {
                        self.send(json!({ "type": "preset", "preset": key }));
                    }
                }
                if state["policy"]["preset"] == "custom" {
                    panel::chip(ui, "逐项改过", Tone::Neutral);
                }
            });
            ui.label(RichText::new("逐项设置在“安全增强”和网页的“安全”页。收紧马上生效，放宽要本人确认。").weak().size(12.0));
        });

        section(ui, "Agent");
        if agents.is_empty() {
            ui.label(RichText::new("这个账号还没有 Agent 接入。").weak());
        }
        for agent in &agents {
            self.agent_card(ui, agent, &computers, busy);
        }

        section(ui, "云端连接器");
        if connectors.is_empty() {
            ui.label(RichText::new("没有授权过云端连接器（claude.ai、ChatGPT 这类）。").weak());
        }
        for connector in &connectors {
            let id = text(connector, "id").to_owned();
            line(ui, 32.0, |ui| {
                ui.label(RichText::new(text(connector, "client")).color(colors.ink).strong());
                ui.label(RichText::new(format!("→ {}", text(connector, "service"))).weak());
                if let Some(at) = connector["usedAt"].as_u64() {
                    ui.label(RichText::new(format!("· {}用过", ago(at))).weak().size(12.0));
                }
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    let key = format!("connector:{id}");
                    let armed = self.confirm.as_deref() == Some(key.as_str());
                    if panel::link_action(ui, if armed { "确认收回" } else { "收回" }, ActionTone::Destructive, !busy).clicked() {
                        if armed { self.confirm = None; self.send(json!({ "type": "revokeConnector", "id": id })); } else { self.confirm = Some(key); }
                    }
                });
            });
        }

        section(ui, "分享出去的服务");
        if shared.is_empty() {
            ui.label(RichText::new("没有分享给别人的服务。").weak());
        }
        for service in &shared {
            let mut parts = Vec::new();
            for (key, unit) in [("people", "位访问者"), ("links", "个分享链接或授权码"), ("organizations", "个组织")] {
                if let Some(count) = service[key].as_u64().filter(|count| *count > 0) { parts.push(format!("{count} {unit}")); }
            }
            line(ui, 30.0, |ui| {
                ui.label(RichText::new(format!("「{}」", text(service, "name"))).color(colors.ink));
                ui.label(RichText::new(parts.join(" · ")).weak());
            });
        }
        if !shared.is_empty() && panel::link_action(ui, "在服务工作台里管理分享", ActionTone::Secondary, !busy).clicked() {
            self.send(json!({ "type": "open", "url": text(state, "workbench") }));
        }

        section(ui, "已停用");
        if suspended.is_empty() {
            ui.label(RichText::new("没有停用的设备或 Agent。").weak());
        }
        for item in &suspended {
            let id = text(item, "id").to_owned();
            line(ui, 32.0, |ui| {
                ui.label(RichText::new(text(item, "name")).color(colors.ink));
                if item["agent"] == true { panel::chip(ui, "Agent", Tone::Accent); }
                ui.label(RichText::new(until(item["restoreUntil"].as_u64()).replace("过期", "之前能恢复")).weak().size(12.0));
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if panel::link_action(ui, "恢复", ActionTone::Primary, !busy).clicked() {
                        self.send(json!({ "type": "restore", "id": id }));
                    }
                });
            });
        }

        section(ui, "操作记录");
        ui.horizontal_wrapped(|ui| {
            let current = state["device"].as_str().unwrap_or("");
            if ui.add_enabled_ui(!busy, |ui| ui.selectable_label(current.is_empty(), "所有电脑")).inner.clicked() && !current.is_empty() {
                self.send(json!({ "type": "device", "id": null }));
            }
            for computer in &computers {
                let id = text(computer, "id");
                if ui.add_enabled_ui(!busy, |ui| ui.selectable_label(current == id, text(computer, "name"))).inner.clicked() && current != id {
                    self.send(json!({ "type": "device", "id": id }));
                }
            }
        });
        if activity.is_empty() {
            ui.label(RichText::new("还没有记录。设备登录、Agent 的操作、服务的调用都会记在这里。").weak());
        }
        for entry in &activity {
            ui.horizontal_wrapped(|ui| {
                ui.label(RichText::new(text(entry, "when")).weak().size(12.0).monospace());
                ui.label(RichText::new(text(entry, "who")).color(colors.ink).strong());
                ui.label(RichText::new(text(entry, "what")).color(if entry["ok"] == false { colors.warning } else { colors.ink }));
                if !text(entry, "where").is_empty() {
                    ui.label(RichText::new(format!("· {}", text(entry, "where"))).weak());
                }
            });
        }
        if panel::link_action(ui, "在网页上看全部记录", ActionTone::Secondary, !busy).clicked() {
            self.send(json!({ "type": "open", "url": text(state, "history") }));
        }
    }

    /// One Agent: where it runs, what it may do (all, or what it was narrowed to), 收窄 and 停用.
    fn agent_card(&mut self, ui: &mut Ui, agent: &Value, computers: &[Value], busy: bool) {
        let colors = Palette::get(ui);
        let id = text(agent, "id").to_owned();
        let name_of = |device: &str| computers.iter().find(|computer| text(computer, "id") == device).map_or_else(|| device.chars().take(8).collect(), |computer| text(computer, "name").to_owned());
        let scopes = &agent["scopes"];
        let summary = if scopes.is_object() {
            let devices = if scopes["devices"] == "*" { "所有电脑".to_owned() } else {
                let names: Vec<String> = scopes["devices"].as_array().map(|list| list.iter().filter_map(Value::as_str).map(name_of).collect()).unwrap_or_default();
                if names.is_empty() { "哪台电脑都不能用".into() } else { names.join("、") }
            };
            let abilities: Vec<&str> = ABILITIES.iter().filter(|(key, _)| scopes["abilities"].as_array().is_some_and(|list| list.iter().any(|item| item == key))).map(|(_, label)| *label).collect();
            format!("已收窄：{devices} · {}", if abilities.is_empty() { "什么都不能做".to_owned() } else { abilities.join("、") })
        } else { "全部权限（和它所在的电脑一样）".to_owned() };
        panel::card(ui, false, |ui| {
            ui.horizontal(|ui| {
                ui.label(RichText::new(text(agent, "name")).color(colors.ink).size(14.5).strong());
                panel::chip(ui, if agent["online"] == true { "在线" } else { "离线" }, if agent["online"] == true { Tone::Success } else { Tone::Neutral });
                if !text(agent, "on").is_empty() { ui.label(RichText::new(format!("在 {}", text(agent, "on"))).weak().size(12.0)); }
            });
            ui.label(RichText::new(summary).color(if scopes.is_object() { colors.accent } else { colors.muted }).size(12.5));
            let editing = self.narrow.as_ref().is_some_and(|narrow| narrow.agent == id);
            if editing {
                self.narrow_form(ui, computers, busy);
                return;
            }
            ui.horizontal(|ui| {
                if panel::link_action(ui, if scopes.is_object() { "修改范围" } else { "收窄" }, ActionTone::Primary, !busy).clicked() {
                    let all = !scopes.is_object() || scopes["devices"] == "*";
                    let devices = scopes["devices"].as_array().map(|list| list.iter().filter_map(Value::as_str).map(str::to_owned).collect()).unwrap_or_default();
                    let abilities = if scopes.is_object() { scopes["abilities"].as_array().map(|list| list.iter().filter_map(Value::as_str).map(str::to_owned).collect()).unwrap_or_default() }
                        else { ABILITIES.iter().map(|(key, _)| (*key).to_owned()).collect() };
                    self.narrow = Some(Narrow { agent: id.clone(), all, devices, abilities });
                }
                let added: Vec<String> = agent["added"].as_array().map(|list| list.iter().filter_map(Value::as_str).map(str::to_owned).collect()).unwrap_or_default();
                if !added.is_empty() && !scopes.is_object() && panel::link_action(ui, "只限它自己加的电脑", ActionTone::Secondary, !busy).clicked() {
                    self.send(json!({ "type": "narrow", "id": id, "scopes": { "devices": added, "abilities": ["control", "command", "files", "browser", "services"] } }));
                }
                let key = format!("agent:{id}");
                let armed = self.confirm.as_deref() == Some(key.as_str());
                if panel::link_action(ui, if armed { "确认停用" } else { "停用" }, ActionTone::Destructive, !busy).clicked() {
                    if armed { self.confirm = None; self.send(json!({ "type": "suspend", "id": id })); } else { self.confirm = Some(key); }
                }
            });
        });
        ui.add_space(6.0);
    }

    fn narrow_form(&mut self, ui: &mut Ui, computers: &[Value], busy: bool) {
        let Some(narrow) = self.narrow.as_mut() else { return };
        ui.add_space(4.0);
        ui.label(RichText::new("能用的电脑").strong());
        ui.horizontal_wrapped(|ui| {
            ui.checkbox(&mut narrow.all, "所有电脑（以后加的也算）");
            if !narrow.all {
                for computer in computers {
                    let id = text(computer, "id").to_owned();
                    let mut on = narrow.devices.contains(&id);
                    if ui.checkbox(&mut on, text(computer, "name")).changed() {
                        if on { narrow.devices.push(id); } else { narrow.devices.retain(|device| *device != id); }
                    }
                }
            }
        });
        ui.label(RichText::new("能做的事").strong());
        ui.horizontal_wrapped(|ui| {
            for (key, label) in ABILITIES {
                let mut on = narrow.abilities.iter().any(|item| item == key);
                if ui.checkbox(&mut on, label).changed() {
                    if on { narrow.abilities.push(key.to_owned()); } else { narrow.abilities.retain(|item| item != key); }
                }
            }
        });
        let (agent, scopes) = (narrow.agent.clone(), json!({ "devices": if narrow.all { json!("*") } else { json!(narrow.devices) }, "abilities": narrow.abilities }));
        ui.horizontal(|ui| {
            if panel::device_action(ui, Icon::Check, "保存", ActionTone::Primary, !busy).clicked() {
                self.send(json!({ "type": "narrow", "id": agent, "scopes": scopes }));
                self.narrow = None;
            }
            if panel::link_action(ui, "恢复全部权限", ActionTone::Secondary, !busy).clicked() {
                self.send(json!({ "type": "narrow", "id": agent, "scopes": null }));
                self.narrow = None;
            }
            if panel::link_action(ui, "取消", ActionTone::Secondary, true).clicked() {
                self.narrow = None;
            }
        });
    }
}

/// A part of the 权限 page.
fn section(ui: &mut Ui, title: &str) {
    ui.add_space(12.0);
    ui.label(RichText::new(title).strong().size(15.0));
    ui.add_space(4.0);
}

pub(crate) fn feedback(ui: &mut Ui, state: &Value) {
    let colors = Palette::get(ui);
    let (text, color, spinner) = if let Some(text) = state["busy"].as_str() {
        (text, colors.muted, true)
    } else if let Some(text) = state["error"].as_str() {
        (text, ui.visuals().error_fg_color, false)
    } else if let Some(text) = state["notice"].as_str() {
        (text, colors.success, false)
    } else {
        return;
    };
    egui::Frame::new().fill(colors.sidebar).corner_radius(8.0).inner_margin(egui::Margin::symmetric(12, 8)).show(ui, |ui| {
        ui.set_width(ui.available_width());
        ui.horizontal(|ui| {
            if spinner {
                ui.spinner();
            } else {
                panel::dot(ui, color);
            }
            ui.label(RichText::new(text).color(color).size(13.0));
        });
    });
    ui.add_space(8.0);
}

/// A row of `height`, its contents centered on one line (a trailing right-to-left part stays on that line too).
pub(crate) fn line<R>(ui: &mut Ui, height: f32, add: impl FnOnce(&mut Ui) -> R) -> R {
    ui.allocate_ui_with_layout(egui::vec2(ui.available_width(), height), Layout::left_to_right(Align::Center), |ui| {
        ui.set_min_height(height);
        add(ui)
    }).inner
}

/// A hairline between parts of a card.
pub(crate) fn divider(ui: &mut Ui) {
    let colors = Palette::get(ui);
    ui.add_space(4.0);
    let (rect, _) = ui.allocate_exact_size(egui::vec2(ui.available_width(), 1.0), egui::Sense::hover());
    ui.painter().hline(rect.x_range(), rect.center().y, egui::Stroke::new(1.0, colors.line));
    ui.add_space(4.0);
}

fn offline(last: Option<u64>) -> String {
    match last.filter(|at| *at > 0) {
        Some(at) => format!("离线 · {}", ago(at)),
        None => "离线".into(),
    }
}

pub(crate) fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or("")
}

/// 仅查看 or 可控制: the short form of a share's rights (the rest on hover).
fn mode(permissions: &Value) -> String {
    if permissions["mode"] == "control" { "可控制".into() } else { "仅查看".into() }
}

/// A field's width: what the line leaves after `reserve` for what follows it, at most `max`.
pub(crate) fn fit(ui: &Ui, reserve: f32, max: f32) -> f32 {
    (ui.available_width() - reserve).clamp(120.0, max)
}

pub(crate) fn rights(permissions: &Value) -> String {
    if permissions["mode"] != "control" {
        return "仅查看".into();
    }
    let extra: Vec<&str> = [("files", "文件"), ("commands", "终端"), ("agents", "Agent")]
        .into_iter().filter(|(key, _)| permissions[*key] == true).map(|(_, label)| label).collect();
    if extra.is_empty() { "可控制".into() } else { format!("可控制 · {}", extra.join("、")) }
}

pub(crate) fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_millis() as u64)
}

/// How long ago, in words (“3 分钟前”).
fn ago(at: u64) -> String {
    let minutes = now_ms().saturating_sub(at) / 60_000;
    match minutes {
        0 => "刚刚".into(),
        1..=59 => format!("{minutes} 分钟前"),
        60..=1439 => format!("{} 小时前", minutes / 60),
        _ => format!("{} 天前", minutes / 1440),
    }
}

/// How long something stays valid (“3 天后过期”).
pub(crate) fn until(at: Option<u64>) -> String {
    let Some(at) = at else { return String::new() };
    let minutes = at.saturating_sub(now_ms()) / 60_000;
    match minutes {
        0 => "即将过期".into(),
        1..=59 => format!("{minutes} 分钟后过期"),
        60..=1439 => format!("{} 小时后过期", minutes / 60),
        _ => format!("{} 天后过期", minutes / 1440),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn texts(state: Value, tab: &'static str, width: f32) -> Vec<String> {
        let mut manage = Manage::new(tab);
        manage.line(state);
        let context = egui::Context::default();
        let output = context.run_ui(egui::RawInput {
            screen_rect: Some(egui::Rect::from_min_size(egui::Pos2::ZERO, egui::vec2(width, 900.0))),
            ..Default::default()
        }, |ui| manage.draw(ui));
        output.shapes.iter().filter_map(|clipped| match &clipped.shape {
            egui::epaint::Shape::Text(text) => Some(text.galley.text().to_owned()),
            _ => None,
        }).collect()
    }

    #[test]
    fn devices_list_the_clients_on_each_and_ask_for_the_password_before_a_change() {
        let state = json!({ "type": "state", "deviceCount": 2, "clientCount": 3, "unlocked": false, "password": { "action": "share" },
            "organizations": [{ "id": "org", "name": "设计组" }],
            "devices": [
                { "name": "MacBook", "self": true, "online": true, "platform": "macOS", "clients": [
                    { "deviceId": "m", "label": "灵栖", "online": true, "own": true },
                    { "deviceId": "c", "label": "Codex", "online": false, "lastSeenAt": 1 }],
                  "share": { "deviceId": "m", "organizations": [] } },
                { "name": "HOME-PC", "online": true, "platform": "Windows", "clients": [
                    { "deviceId": "h", "label": "灵栖", "online": true }],
                  "share": { "deviceId": "h", "organizations": [{ "organizationId": "org", "organizationName": "设计组",
                    "permissions": { "mode": "control", "files": true, "commands": false, "agents": false } }] } }] });
        let shown = texts(state, "clients", 520.0);
        for expected in ["2 台设备 · 3 个客户端", "MacBook", "本机", "Codex", "HOME-PC", "设计组 · 可控制", "确认账号密码", "退出登录", "共享到组织"] {
            assert!(shown.iter().any(|text| text == expected), "missing {expected}: {shown:?}");
        }
        // Codex and HOME-PC sign out here; this computer's own linxiq goes to the account page to sign out.
        assert_eq!(shown.iter().filter(|text| *text == "退出登录").count(), 3);
    }

    #[test]
    fn organizations_and_invites_draw_their_lists() {
        let organizations = json!({ "type": "state", "selected": "org",
            "organizations": [{ "id": "org", "name": "设计组", "role": "admin", "memberCount": 2, "deviceCount": 1 }],
            "detail": { "name": "设计组", "role": "admin", "members": [{ "email": "a@example.test", "role": "admin" }, { "email": "b@example.test", "role": "member" }],
                "devices": [{ "name": "wtgeo-pc", "online": true, "owner": "b@example.test", "permissions": { "mode": "view" } }] },
            "computers": [{ "name": "MacBook", "self": true, "deviceId": "m", "organizations": [] }] });
        let shown = texts(organizations, "organizations", 520.0);
        for expected in ["设计组", "管理员", "2 位成员 · 1 台共享设备", "a@example.test", "wtgeo-pc", "· b@example.test", "仅查看", "MacBook", "本机", "未共享", "共享", "生成邀请链接", "退出组织"] {
            assert!(shown.iter().any(|text| text == expected), "missing {expected}: {shown:?}");
        }
        let invites = json!({ "type": "state", "limit": 10, "signupUrl": "https://remote.example.test/app/signup",
            "issued": { "code": "ABCD-EFGH-IJKL-MNOP", "expiresAt": now_ms() + 3 * 86_400_000 + 60_000 },
            "invites": [{ "inviteId": "i", "expiresAt": now_ms() + 3 * 86_400_000 + 60_000 }] });
        let shown = texts(invites, "invites", 520.0);
        for expected in ["ABCD-EFGH-IJKL-MNOP", "未使用的邀请 1 / 10", "不限邮箱", "3 天后过期", "作废", "生成邀请码", "复制"] {
            assert!(shown.iter().any(|text| text == expected), "missing {expected}: {shown:?}");
        }
    }
}
