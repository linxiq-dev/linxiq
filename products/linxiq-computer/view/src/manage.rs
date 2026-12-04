//! The account inside the device panel (products/linxiq-computer/account-manage.js): its devices with the clients
//! signed in on each, organizations, and signup invites. A change the runtime has no account session for asks for the
//! account password here, then runs.
use crate::stream::emit;
use egui::{Color32, RichText, Ui};
use serde_json::{json, Value};
use std::time::{SystemTime, UNIX_EPOCH};

const GREEN: Color32 = Color32::from_rgb(52, 160, 80);
const RED: Color32 = Color32::from_rgb(220, 70, 60);

/// An open share form: which computer, to which organization, with what rights.
struct Share {
    device: String,
    organization: String,
    control: bool,
    files: bool,
    commands: bool,
    agents: bool,
}

pub struct Manage {
    tab: &'static str,
    state: Option<Value>,
    password: String,
    /// The account's email, asked with the password on a computer that does not know it.
    account: String,
    name: String,
    code: String,
    email: String,
    days: u32,
    /// The client, invite or organization a second click confirms (退出登录、作废、退出组织).
    confirm: Option<String>,
    share: Option<Share>,
}

impl Manage {
    pub fn new(tab: &'static str) -> Self {
        Self { tab, state: None, password: String::new(), account: String::new(), name: String::new(), code: String::new(), email: String::new(), days: 7, confirm: None, share: None }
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
            ui.spinner();
            return;
        };
        ui.push_id(("manage", self.tab), |ui| {
            let busy = state["busy"].is_string();
            if let Some(text) = state["busy"].as_str() {
                ui.horizontal(|ui| {
                    ui.spinner();
                    ui.label(text);
                });
            }
            if let Some(text) = state["error"].as_str() {
                ui.colored_label(RED, text);
            } else if let Some(text) = state["notice"].as_str() {
                ui.colored_label(GREEN, text);
            }
            if state["password"].is_object() {
                self.password_prompt(ui, busy, state["password"]["email"] == true);
            }
            ui.add_space(6.0);
            match self.tab {
                "clients" => self.clients(ui, &state, busy),
                "organizations" => self.organizations(ui, &state, busy),
                _ => self.invites(ui, &state, busy),
            }
            ui.add_space(12.0);
            if ui.add_enabled(!busy, egui::Button::new("刷新")).clicked() {
                self.send(json!({ "type": "refresh" }));
            }
        });
    }

    fn password_prompt(&mut self, ui: &mut Ui, busy: bool, email: bool) {
        egui::Frame::group(ui.style()).inner_margin(egui::Margin::same(12)).show(ui, |ui| {
            ui.label(RichText::new("确认账号密码").strong());
            ui.label(RichText::new("修改账号、组织或共享前需要确认密码；确认后 8 小时内不再询问，密码不会保存在这台电脑上。").weak());
            ui.add_space(6.0);
            if email {
                ui.add_enabled(!busy, egui::TextEdit::singleline(&mut self.account).hint_text("账号邮箱").desired_width(220.0));
            }
            ui.horizontal(|ui| {
                let field = ui.add_enabled(!busy, egui::TextEdit::singleline(&mut self.password).password(true).hint_text("账号密码").desired_width(220.0));
                let enter = field.lost_focus() && ui.input(|input| input.key_pressed(egui::Key::Enter));
                let ready = !self.password.is_empty() && (!email || !self.account.trim().is_empty());
                if (ui.add_enabled(!busy && ready, egui::Button::new("确认")).clicked() || enter) && ready {
                    let password = std::mem::take(&mut self.password);
                    self.send(json!({ "type": "unlock", "password": password, "email": self.account.trim() }));
                }
                if ui.add_enabled(!busy, egui::Button::new("取消")).clicked() {
                    self.password.clear();
                    self.send(json!({ "type": "cancel" }));
                }
            });
        });
        ui.add_space(8.0);
    }

    /// The account's devices, each with the clients signed in on it, and their organization sharing.
    fn clients(&mut self, ui: &mut Ui, state: &Value, busy: bool) {
        let devices = state["devices"].as_array().cloned().unwrap_or_default();
        let organizations = state["organizations"].as_array().cloned().unwrap_or_default();
        ui.label(RichText::new(format!("{} 台设备 · {} 个客户端", state["deviceCount"].as_u64().unwrap_or(0), state["clientCount"].as_u64().unwrap_or(0))).weak());
        ui.add_space(8.0);
        if devices.is_empty() {
            ui.label(RichText::new("账号里还没有设备。").weak());
        }
        for device in &devices {
            ui.horizontal(|ui| {
                ui.label(RichText::new(text(device, "name")).strong().size(15.0));
                if device["self"] == true {
                    ui.label(RichText::new("本机").weak());
                }
                presence(ui, device["online"] == true, device["lastSeenAt"].as_u64());
                ui.label(RichText::new(text(device, "platform")).weak().small());
            });
            for client in device["clients"].as_array().into_iter().flatten() {
                let id = text(client, "deviceId").to_owned();
                ui.horizontal(|ui| {
                    ui.add_space(18.0);
                    ui.label(text(client, "label"));
                    presence(ui, client["online"] == true, client["lastSeenAt"].as_u64());
                    if client["needsSignIn"] == true {
                        ui.colored_label(Color32::from_rgb(214, 140, 40), "需重新登录");
                    }
                    if !text(client, "version").is_empty() {
                        ui.label(RichText::new(text(client, "version")).weak().small());
                    }
                    if client["own"] != true {
                        if self.confirm.as_deref() == Some(id.as_str()) {
                            if ui.add_enabled(!busy, egui::Button::new(RichText::new("确认退出").color(RED))).clicked() {
                                self.confirm = None;
                                self.send(json!({ "type": "signOut", "deviceId": id }));
                            }
                            if ui.button("取消").clicked() {
                                self.confirm = None;
                            }
                        } else if ui.add_enabled(!busy, egui::Button::new("退出登录").small())
                            .on_hover_text("这个客户端会从账号里移除，需要在那台电脑上重新登录才能再用").clicked()
                        {
                            self.confirm = Some(id.clone());
                        }
                    }
                });
            }
            if let Some(share) = device["share"].as_object() {
                let device_id = share.get("deviceId").and_then(Value::as_str).unwrap_or("").to_owned();
                let grants = share.get("organizations").and_then(Value::as_array).cloned().unwrap_or_default();
                ui.horizontal_wrapped(|ui| {
                    ui.add_space(18.0);
                    ui.label(RichText::new("组织共享：").weak());
                    if grants.is_empty() {
                        ui.label(RichText::new("未共享").weak());
                    }
                    for grant in &grants {
                        ui.label(format!("{}（{}）", text(grant, "organizationName"), rights(&grant["permissions"])));
                    }
                    if !organizations.is_empty() && self.share.as_ref().is_none_or(|open| open.device != device_id)
                        && ui.add_enabled(!busy, egui::Button::new("共享到组织…").small()).clicked()
                    {
                        let first = grants.first().map(|grant| text(grant, "organizationId").to_owned())
                            .unwrap_or_else(|| organizations.first().map(|org| text(org, "id").to_owned()).unwrap_or_default());
                        self.open_share(&device_id, &first, &grants);
                    }
                });
                let choices: Vec<(String, String)> = organizations.iter().map(|org| (text(org, "id").to_owned(), text(org, "name").to_owned())).collect();
                self.share_form(ui, &device_id, &grants, &choices, busy);
            }
            ui.separator();
        }
        if organizations.is_empty() {
            ui.label(RichText::new("还没有加入组织。要把电脑共享给别人，先在「组织」里创建或加入一个组织。").weak());
        }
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
        let mut send = None;
        let mut close = false;
        egui::Frame::group(ui.style()).inner_margin(egui::Margin::same(10)).show(ui, |ui| {
            if organizations.len() > 1 {
                let selected = organizations.iter().find(|(id, _)| *id == open.organization).map_or("选择组织", |(_, name)| name.as_str()).to_owned();
                egui::ComboBox::from_id_salt(("share-organization", device)).selected_text(selected).show_ui(ui, |ui| {
                    for (id, name) in organizations {
                        ui.selectable_value(&mut open.organization, id.clone(), name);
                    }
                });
            } else if let Some((_, name)) = organizations.first() {
                ui.label(format!("共享到「{name}」"));
            }
            ui.horizontal(|ui| {
                ui.radio_value(&mut open.control, false, "仅查看");
                ui.radio_value(&mut open.control, true, "可控制");
            });
            if open.control {
                ui.horizontal(|ui| {
                    ui.checkbox(&mut open.files, "读写文件");
                    ui.checkbox(&mut open.commands, "终端");
                    ui.checkbox(&mut open.agents, "Agent 操作");
                });
            }
            ui.label(RichText::new("组织里的其他成员会在他们的设备列表里看到这台电脑，并按这里的权限连接。").weak().small());
            ui.horizontal(|ui| {
                let shared = grants.iter().any(|grant| grant["organizationId"] == open.organization.as_str());
                if ui.add_enabled(!busy && !open.organization.is_empty(), egui::Button::new(if shared { "保存" } else { "共享" })).clicked() {
                    send = Some(json!({ "type": "share", "deviceId": device, "organizationId": open.organization,
                        "permissions": { "mode": if open.control { "control" } else { "view" }, "files": open.files, "commands": open.commands, "agents": open.agents } }));
                    close = true;
                }
                if shared && ui.add_enabled(!busy, egui::Button::new(RichText::new("停止共享").color(RED))).clicked() {
                    send = Some(json!({ "type": "share", "share": false, "deviceId": device, "organizationId": open.organization }));
                    close = true;
                }
                if ui.button("取消").clicked() {
                    close = true;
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
        ui.horizontal(|ui| {
            ui.add_enabled(!busy, egui::TextEdit::singleline(&mut self.code).hint_text("粘贴组织邀请链接或邀请码").desired_width(260.0));
            if ui.add_enabled(!busy && !self.code.trim().is_empty(), egui::Button::new("加入组织")).clicked() {
                let code = std::mem::take(&mut self.code);
                self.send(json!({ "type": "join", "code": code }));
            }
        });
        ui.horizontal(|ui| {
            ui.add_enabled(!busy, egui::TextEdit::singleline(&mut self.name).hint_text("新组织名称").desired_width(260.0));
            if ui.add_enabled(!busy && !self.name.trim().is_empty(), egui::Button::new("创建组织")).clicked() {
                let name = std::mem::take(&mut self.name);
                self.send(json!({ "type": "create", "name": name }));
            }
        });
        ui.add_space(10.0);
        let organizations = state["organizations"].as_array().cloned().unwrap_or_default();
        if organizations.is_empty() {
            ui.label(RichText::new("还没有加入任何组织。可以创建一个，或者用别人发来的邀请链接加入。").weak());
            return;
        }
        let selected = text(state, "selected").to_owned();
        for org in &organizations {
            let id = text(org, "id");
            let role = if org["role"] == "admin" { "管理员" } else { "成员" };
            let label = format!("{} · {} · {} 位成员 · {} 台共享设备", text(org, "name"), role, org["memberCount"].as_u64().unwrap_or(0), org["deviceCount"].as_u64().unwrap_or(0));
            if ui.selectable_label(id == selected, label).clicked() && id != selected {
                self.share = None;
                self.send(json!({ "type": "select", "id": id }));
            }
        }
        let detail = &state["detail"];
        if !detail.is_object() {
            return;
        }
        ui.separator();
        ui.label(RichText::new(text(detail, "name")).strong().size(16.0));
        ui.add_space(4.0);
        ui.label(RichText::new("成员").weak());
        for member in detail["members"].as_array().into_iter().flatten() {
            let role = if member["role"] == "admin" { "（管理员）" } else { "" };
            ui.label(format!("{}{}", text(member, "email"), role));
        }
        ui.add_space(6.0);
        ui.label(RichText::new("共享的设备").weak());
        let devices = detail["devices"].as_array().cloned().unwrap_or_default();
        if devices.is_empty() {
            ui.label(RichText::new("还没有成员共享设备。").weak());
        }
        for device in &devices {
            ui.horizontal(|ui| {
                ui.label(text(device, "name"));
                presence(ui, device["online"] == true, device["lastSeenAt"].as_u64());
                let owner = if device["mine"] == true { "我共享的".to_owned() } else { text(device, "owner").to_owned() };
                ui.label(RichText::new(format!("{owner} · {}", rights(&device["permissions"]))).weak());
            });
        }
        ui.add_space(6.0);
        ui.label(RichText::new("我的电脑").weak());
        let organization = (selected.clone(), text(detail, "name").to_owned());
        for computer in state["computers"].as_array().cloned().unwrap_or_default() {
            let device_id = text(&computer, "deviceId").to_owned();
            let grants = computer["organizations"].as_array().cloned().unwrap_or_default();
            let here = grants.iter().find(|grant| grant["organizationId"] == selected.as_str()).cloned();
            ui.horizontal(|ui| {
                ui.label(format!("{}{}", text(&computer, "name"), if computer["self"] == true { "（本机）" } else { "" }));
                match &here {
                    Some(grant) => ui.colored_label(GREEN, format!("已共享 · {}", rights(&grant["permissions"]))),
                    None => ui.label(RichText::new("未共享").weak()),
                };
                if self.share.as_ref().is_none_or(|open| open.device != device_id)
                    && ui.add_enabled(!busy, egui::Button::new(if here.is_some() { "修改…" } else { "共享…" }).small()).clicked()
                {
                    self.open_share(&device_id, &selected, &grants);
                }
            });
            self.share_form(ui, &device_id, &grants, std::slice::from_ref(&organization), busy);
        }
        ui.add_space(8.0);
        if detail["role"] == "admin" {
            ui.horizontal(|ui| {
                ui.add_enabled(!busy, egui::TextEdit::singleline(&mut self.email).hint_text("限定对方邮箱（可选）").desired_width(220.0));
                if ui.add_enabled(!busy, egui::Button::new("生成邀请链接")).clicked() {
                    let email = std::mem::take(&mut self.email);
                    self.send(json!({ "type": "invite", "organizationId": selected, "email": email }));
                }
            });
            let link = &state["link"];
            if link["organizationId"] == selected.as_str() {
                ui.horizontal_wrapped(|ui| {
                    ui.label(RichText::new(text(link, "url")).monospace());
                    if ui.button("复制").clicked() {
                        ui.ctx().copy_text(text(link, "url").to_owned());
                    }
                });
                ui.label(RichText::new(format!("对方在灵栖客户端「组织」里粘贴这个链接加入{}。", until(link["expiresAt"].as_u64()))).weak().small());
            }
        }
        let leave = format!("leave:{selected}");
        if self.confirm.as_deref() == Some(leave.as_str()) {
            ui.horizontal(|ui| {
                if ui.add_enabled(!busy, egui::Button::new(RichText::new("确认退出组织").color(RED))).clicked() {
                    self.confirm = None;
                    self.send(json!({ "type": "leave", "organizationId": selected }));
                }
                if ui.button("取消").clicked() {
                    self.confirm = None;
                }
            });
        } else if ui.add_enabled(!busy, egui::Button::new("退出组织")).on_hover_text("退出后你共享到这个组织的电脑也会停止共享").clicked() {
            self.confirm = Some(leave);
        }
    }

    fn invites(&mut self, ui: &mut Ui, state: &Value, busy: bool) {
        let invites = state["invites"].as_array().cloned().unwrap_or_default();
        let limit = state["limit"].as_u64();
        let full = limit.is_some_and(|limit| invites.len() as u64 >= limit);
        ui.label(RichText::new("邀请码只能用一次。对方用它注册自己的灵栖账号；要一起用组织共享的电脑，注册后再到「组织」里加入。").weak());
        ui.add_space(6.0);
        ui.horizontal(|ui| {
            ui.add_enabled(!busy && !full, egui::TextEdit::singleline(&mut self.email).hint_text("限定邮箱（可选）").desired_width(220.0));
            ui.label("有效");
            ui.add_enabled(!busy && !full, egui::DragValue::new(&mut self.days).range(1..=30).suffix(" 天"));
            if ui.add_enabled(!busy && !full, egui::Button::new("生成邀请码")).clicked() {
                let email = std::mem::take(&mut self.email);
                self.send(json!({ "type": "create", "email": email, "days": self.days }));
            }
        });
        if full {
            ui.label(RichText::new(format!("未使用的邀请码最多 {} 个，作废不用的或等对方注册后可以再生成。", limit.unwrap_or(0))).weak());
        }
        let issued = &state["issued"];
        if issued.is_object() {
            egui::Frame::group(ui.style()).inner_margin(egui::Margin::same(10)).show(ui, |ui| {
                ui.horizontal(|ui| {
                    ui.label(RichText::new(text(issued, "code")).monospace().size(18.0).strong());
                    if ui.button("复制").clicked() {
                        ui.ctx().copy_text(text(issued, "code").to_owned());
                    }
                });
                let only = issued["email"].as_str().map(|email| format!("，只能用 {email} 注册")).unwrap_or_default();
                ui.label(RichText::new(format!("对方在灵栖客户端「账户 → 注册」里填写，或打开 {} 注册{only}；{}。",
                    text(state, "signupUrl"), until(issued["expiresAt"].as_u64()))).weak().small());
            });
        }
        ui.add_space(10.0);
        let count = match limit {
            Some(limit) => format!("我发出的未使用邀请 · {} / {limit}", invites.len()),
            None => format!("我发出的未使用邀请 · {}", invites.len()),
        };
        ui.label(RichText::new(count).weak());
        if invites.is_empty() {
            ui.label(RichText::new("没有未使用的邀请。").weak());
        }
        for invite in &invites {
            let id = text(invite, "inviteId").to_owned();
            ui.horizontal(|ui| {
                ui.label(invite["email"].as_str().unwrap_or("不限邮箱"));
                ui.label(RichText::new(until(invite["expiresAt"].as_u64())).weak());
                if self.confirm.as_deref() == Some(id.as_str()) {
                    if ui.add_enabled(!busy, egui::Button::new(RichText::new("确认作废").color(RED))).clicked() {
                        self.confirm = None;
                        self.send(json!({ "type": "withdraw", "inviteId": id }));
                    }
                    if ui.button("取消").clicked() {
                        self.confirm = None;
                    }
                } else if ui.add_enabled(!busy, egui::Button::new("作废").small()).clicked() {
                    self.confirm = Some(id.clone());
                }
            });
        }
    }
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or("")
}

fn rights(permissions: &Value) -> String {
    if permissions["mode"] != "control" {
        return "仅查看".into();
    }
    let extra: Vec<&str> = [("files", "文件"), ("commands", "终端"), ("agents", "Agent")]
        .into_iter().filter(|(key, _)| permissions[*key] == true).map(|(_, label)| label).collect();
    if extra.is_empty() { "可控制".into() } else { format!("可控制 · {}", extra.join("、")) }
}

fn now_ms() -> u64 {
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
fn until(at: Option<u64>) -> String {
    let Some(at) = at else { return String::new() };
    let minutes = at.saturating_sub(now_ms()) / 60_000;
    match minutes {
        0 => "即将过期".into(),
        1..=59 => format!("{minutes} 分钟后过期"),
        60..=1439 => format!("{} 小时后过期", minutes / 60),
        _ => format!("{} 天后过期", minutes / 1440),
    }
}

fn presence(ui: &mut Ui, online: bool, last: Option<u64>) {
    if online {
        ui.colored_label(GREEN, "在线");
    } else {
        let text = match last.filter(|at| *at > 0) {
            Some(at) => format!("离线 · {}", ago(at)),
            None => "离线".into(),
        };
        ui.label(RichText::new(text).weak());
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
        for expected in ["2 台设备 · 3 个客户端", "MacBook", "本机", "Codex", "HOME-PC", "设计组（可控制 · 文件）", "确认账号密码", "退出登录", "共享到组织…"] {
            assert!(shown.iter().any(|text| text == expected), "missing {expected}: {shown:?}");
        }
        // This computer's own linxiq signs out from the account page, not here: one 退出登录 for Codex, one for HOME-PC.
        assert_eq!(shown.iter().filter(|text| *text == "退出登录").count(), 2);
    }

    #[test]
    fn organizations_and_invites_draw_their_lists() {
        let organizations = json!({ "type": "state", "selected": "org",
            "organizations": [{ "id": "org", "name": "设计组", "role": "admin", "memberCount": 2, "deviceCount": 1 }],
            "detail": { "name": "设计组", "role": "admin", "members": [{ "email": "a@example.test", "role": "admin" }, { "email": "b@example.test", "role": "member" }],
                "devices": [{ "name": "wtgeo-pc", "online": true, "owner": "b@example.test", "permissions": { "mode": "view" } }] },
            "computers": [{ "name": "MacBook", "self": true, "deviceId": "m", "organizations": [] }] });
        let shown = texts(organizations, "organizations", 520.0);
        for expected in ["设计组 · 管理员 · 2 位成员 · 1 台共享设备", "a@example.test（管理员）", "wtgeo-pc", "b@example.test · 仅查看", "MacBook（本机）", "共享…", "生成邀请链接", "退出组织"] {
            assert!(shown.iter().any(|text| text == expected), "missing {expected}: {shown:?}");
        }
        let invites = json!({ "type": "state", "limit": 10, "signupUrl": "https://remote.example.test/app/signup",
            "issued": { "code": "ABCD-EFGH-IJKL-MNOP", "expiresAt": now_ms() + 3 * 86_400_000 + 60_000 },
            "invites": [{ "inviteId": "i", "expiresAt": now_ms() + 3 * 86_400_000 + 60_000 }] });
        let shown = texts(invites, "invites", 520.0);
        for expected in ["ABCD-EFGH-IJKL-MNOP", "我发出的未使用邀请 · 1 / 10", "不限邮箱", "3 天后过期", "作废", "生成邀请码"] {
            assert!(shown.iter().any(|text| text == expected), "missing {expected}: {shown:?}");
        }
    }
}
