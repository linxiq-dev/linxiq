//! 远程协助 in the device panel (products/linxiq-computer/assist.js): this computer's device code and temporary
//! password, who may connect with them and how, one-time invites for someone or for an Agent, and who assists now.
use crate::manage::{feedback, fit, line, now_ms, rights, text, until};
use crate::panel_style::{self as panel, ActionTone, Icon, Palette};
use crate::stream::emit;
use egui::{Align, Layout, RichText, Ui};
use serde_json::{json, Value};

/// Rights as the forms edit them.
#[derive(Clone, Copy, PartialEq)]
struct Rights {
    control: bool,
    files: bool,
    commands: bool,
    agents: bool,
}

impl Rights {
    const ASSIST: Rights = Rights { control: true, files: true, commands: false, agents: false };
    const VIEW: Rights = Rights { control: false, files: false, commands: false, agents: false };
    const AI: Rights = Rights { control: true, files: true, commands: true, agents: true };

    fn of(value: &Value) -> Self {
        if value["mode"] != "control" {
            return Self::VIEW;
        }
        Self { control: true, files: value["files"] == true, commands: value["commands"] == true, agents: value["agents"] == true }
    }

    fn json(self) -> Value {
        if !self.control {
            return json!({ "mode": "view", "files": false, "commands": false, "agents": false });
        }
        json!({ "mode": "control", "files": self.files, "commands": self.commands, "agents": self.agents })
    }

    fn edit(&mut self, ui: &mut Ui) {
        ui.horizontal_wrapped(|ui| {
            ui.selectable_value(&mut self.control, false, "仅查看");
            ui.selectable_value(&mut self.control, true, "可控制");
            if self.control {
                ui.add_space(8.0);
                ui.checkbox(&mut self.files, "传文件");
                ui.checkbox(&mut self.commands, "终端");
                ui.checkbox(&mut self.agents, "AI 操作");
            }
        });
    }
}

const PRESETS: [(&str, &str, Rights); 3] = [
    ("assist", "远程协助", Rights::ASSIST),
    ("view", "仅查看", Rights::VIEW),
    ("ai", "AI 排查", Rights::AI),
];
const REDEEM: [(u32, &str); 4] = [(30, "30 分钟"), (60, "1 小时"), (24 * 60, "1 天"), (7 * 24 * 60, "7 天")];
const SESSION: [(u32, &str); 4] = [(30, "30 分钟"), (60, "1 小时"), (120, "2 小时"), (8 * 60, "8 小时")];

pub struct Assist {
    state: Option<Value>,
    reveal: bool,
    /// The default rights being edited (修改), or none.
    defaults: Option<Rights>,
    preset: &'static str,
    custom: Rights,
    recipient: String,
    redeem: u32,
    session: u32,
    /// The invite or assistance a second click confirms (作废、结束).
    confirm: Option<String>,
}

impl Default for Assist {
    fn default() -> Self {
        Self { state: None, reveal: false, defaults: None, preset: "assist", custom: Rights::ASSIST, recipient: String::new(),
            redeem: 60, session: 120, confirm: None }
    }
}

impl Assist {
    pub fn line(&mut self, message: Value) {
        if message["type"] == "state" {
            self.state = Some(message);
        }
    }

    fn send(&self, data: Value) {
        emit(json!({ "type": "panel-action", "tab": "assist", "data": data }));
    }

    pub fn draw(&mut self, ui: &mut Ui) {
        let Some(state) = self.state.clone() else {
            ui.add_space(12.0);
            ui.spinner();
            return;
        };
        ui.push_id("assist", |ui| {
            let busy = state["busy"].is_string();
            feedback(ui, &state);
            if state["unsupported"] == true {
                panel::card(ui, false, |ui| {
                    ui.label(RichText::new("当前连接的 Remote 服务还不支持远程协助，服务更新后这里会显示本机的设备码。").weak().size(13.0));
                });
                return;
            }
            if state["code"].is_null() {
                line(ui, 32.0, |ui| {
                    ui.spinner();
                    ui.label(RichText::new("正在准备本机的设备码…").weak().size(13.0));
                });
                return;
            }
            self.code(ui, &state, busy);
            if state["request"].is_object() {
                ui.add_space(10.0);
                self.request(ui, &state["request"], busy);
            }
            self.sessions(ui, &state, busy);
            self.settings(ui, &state, busy);
            self.invite(ui, &state, busy);
            self.invites(ui, &state, busy);
            ui.add_space(16.0);
        });
    }

    /// The device code and its password, large enough to read out over the phone.
    fn code(&mut self, ui: &mut Ui, state: &Value, busy: bool) {
        let colors = Palette::get(ui);
        let enabled = state["enabled"] != false;
        panel::card(ui, true, |ui| {
            // Side by side in a wide window, one under the other in a narrow one.
            if ui.available_width() >= 560.0 {
                ui.columns(2, |columns| {
                    code_block(&mut columns[0], state);
                    self.password_block(&mut columns[1], state, busy, enabled);
                });
            } else {
                code_block(ui, state);
                ui.add_space(6.0);
                self.password_block(ui, state, busy, enabled);
            }
            ui.add_space(4.0);
            let note = if !enabled {
                ("已关闭设备码连接：别人现在不能用设备码和密码连进来，一次性协助码照常可用。", colors.warning)
            } else if state["confirm"] == true {
                ("对方输入设备码和临时密码后，要你在这台电脑上点「允许」才能连上。密码用过一次就自动更换。", colors.muted)
            } else {
                ("对方在灵栖里输入设备码和临时密码就能连上，不需要登录账号。密码用过一次就自动更换。", colors.muted)
            };
            ui.label(RichText::new(note.0).color(note.1).size(12.0));
            ui.label(RichText::new("只告诉你信任的人。有人自称客服、警察或银行，在电话、短信里要你的设备码和密码，都是诈骗。")
                .color(colors.warning).size(12.0));
        });
    }

    fn password_block(&mut self, ui: &mut Ui, state: &Value, busy: bool, enabled: bool) {
        let colors = Palette::get(ui);
        ui.label(RichText::new("临时密码").weak().size(12.0));
        line(ui, 40.0, |ui| {
            let password = text(state, "passwordText");
            let shown = if password.is_empty() { "——".to_owned() } else if self.reveal { password.to_owned() } else { "••••••".to_owned() };
            ui.label(RichText::new(shown).monospace().size(26.0).strong().color(if enabled { colors.ink } else { colors.muted }));
            if !password.is_empty() {
                if panel::link_action(ui, if self.reveal { "隐藏" } else { "显示" }, ActionTone::Secondary, true).clicked() {
                    self.reveal = !self.reveal;
                }
                if panel::link_action(ui, "复制", ActionTone::Secondary, true).clicked() {
                    ui.ctx().copy_text(password.to_owned());
                }
            }
            if panel::link_action(ui, "换一个", ActionTone::Secondary, !busy).clicked() {
                self.send(json!({ "type": "rotate" }));
            }
        });
    }

    /// Someone asks to connect (with "confirm each connection" on).
    fn request(&mut self, ui: &mut Ui, request: &Value, busy: bool) {
        let colors = Palette::get(ui);
        panel::card(ui, true, |ui| {
            line(ui, 30.0, |ui| {
                panel::tile(ui, Icon::Connect, true);
                ui.label(RichText::new(format!("{} 请求连接这台电脑", who(&request["controller"]))).color(colors.ink).size(14.0).strong());
            });
            ui.label(RichText::new(format!("权限：{}　·　{}", rights(&request["permissions"]),
                if request["source"] == "invite" { "用一次性协助码" } else { "用设备码和临时密码" })).weak().size(12.0));
            ui.horizontal(|ui| {
                let id = text(request, "id").to_owned();
                if panel::device_action(ui, Icon::Connect, "允许", ActionTone::Primary, !busy).clicked() {
                    self.send(json!({ "type": "decide", "requestId": id, "allow": true }));
                }
                if panel::device_action(ui, Icon::Close, "拒绝", ActionTone::Secondary, !busy).clicked() {
                    self.send(json!({ "type": "decide", "requestId": id, "allow": false }));
                }
                ui.label(RichText::new(until(request["expiresAt"].as_u64()).replace("过期", "自动拒绝")).weak().size(12.0));
            });
        });
    }

    fn sessions(&mut self, ui: &mut Ui, state: &Value, busy: bool) {
        let colors = Palette::get(ui);
        let sessions = state["sessions"].as_array().cloned().unwrap_or_default();
        panel::section(ui, &format!("正在协助 · {}", sessions.len()));
        if sessions.is_empty() {
            ui.label(RichText::new("现在没有人在协助这台电脑。").weak().size(12.0));
            return;
        }
        for session in &sessions {
            let id = text(session, "grantId").to_owned();
            line(ui, 44.0, |ui| {
                panel::tile(ui, if session["controller"]["kind"] == "agent" { Icon::Computer } else { Icon::Person }, false);
                text_block(ui, 150.0, RichText::new(who(&session["controller"])).color(colors.ink).size(14.0),
                    RichText::new(format!("{} · {}", rights(&session["permissions"]), ends(session["endsAt"].as_u64()))).weak().size(12.0));
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if self.confirm.as_deref() == Some(id.as_str()) {
                        if panel::link_action(ui, "取消", ActionTone::Secondary, true).clicked() {
                            self.confirm = None;
                        }
                        if panel::link_action(ui, "确认结束", ActionTone::Destructive, !busy).clicked() {
                            self.confirm = None;
                            self.send(json!({ "type": "end", "grantId": id }));
                        }
                    } else if panel::link_action(ui, "结束协助", ActionTone::Destructive, !busy).clicked() {
                        self.confirm = Some(id.clone());
                    }
                });
            });
        }
        if sessions.len() > 1 && panel::link_action(ui, "全部结束", ActionTone::Destructive, !busy).clicked() {
            self.send(json!({ "type": "end" }));
        }
    }

    fn settings(&mut self, ui: &mut Ui, state: &Value, busy: bool) {
        panel::section(ui, "设备码连接");
        let enabled = state["enabled"] != false;
        let confirm = state["confirm"] == true;
        row(ui, "允许用设备码和临时密码连接", |ui| {
            if panel::toggle(ui, enabled, !busy, "允许用设备码和临时密码连接").clicked() {
                self.send(json!({ "type": "settings", "enabled": !enabled }));
            }
        });
        row(ui, "连接前需要我确认", |ui| {
            if panel::toggle(ui, confirm, !busy, "连接前需要我确认").clicked() {
                self.send(json!({ "type": "settings", "confirm": !confirm }));
            }
        });
        let current = Rights::of(&state["permissions"]);
        row(ui, &format!("连进来的人可以：{}", rights(&state["permissions"])), |ui| {
            if self.defaults.is_none() && panel::link_action(ui, "修改", ActionTone::Secondary, !busy).clicked() {
                self.defaults = Some(current);
            }
        });
        if let Some(mut editing) = self.defaults {
            let colors = Palette::get(ui);
            let mut close = false;
            egui::Frame::new().fill(colors.sidebar).corner_radius(8.0).inner_margin(egui::Margin::symmetric(12, 10)).show(ui, |ui| {
                ui.set_width(ui.available_width());
                editing.edit(ui);
                ui.label(RichText::new("终端和 AI 操作能直接改动这台电脑，只在需要时打开。一次性协助码另外选权限。").weak().size(12.0));
                ui.horizontal(|ui| {
                    if panel::device_action(ui, Icon::Shield, "保存", ActionTone::Primary, !busy).clicked() {
                        self.send(json!({ "type": "settings", "permissions": editing.json() }));
                        close = true;
                    }
                    if panel::link_action(ui, "取消", ActionTone::Secondary, true).clicked() {
                        close = true;
                    }
                });
            });
            self.defaults = if close { None } else { Some(editing) };
        }
    }

    /// A one-time invite: for someone to type into their linxiq, or for an Agent to connect with (link_assist).
    fn invite(&mut self, ui: &mut Ui, state: &Value, busy: bool) {
        let colors = Palette::get(ui);
        panel::section(ui, "一次性协助码");
        panel::card(ui, false, |ui| {
            ui.label(RichText::new("生成一个只能用一次的协助码发给对方，不用告诉他密码；也可以发给 AI（如 Claude Code、Codex），让它连上来帮你排查问题。")
                .weak().size(12.0));
            ui.add_space(4.0);
            ui.horizontal_wrapped(|ui| {
                ui.label(RichText::new("权限").weak().size(12.0));
                for (key, label, _) in PRESETS {
                    ui.selectable_value(&mut self.preset, key, label);
                }
                ui.selectable_value(&mut self.preset, "custom", "自定义");
            });
            if self.preset == "custom" {
                self.custom.edit(ui);
            } else if let Some((_, _, preset)) = PRESETS.iter().find(|(key, _, _)| *key == self.preset) {
                ui.label(RichText::new(rights(&preset.json())).weak().size(12.0));
            }
            panel::field(ui, &mut self.recipient, "只给这个账号用（对方的邮箱，可选）", fit(ui, 0.0, 320.0), false, !busy);
            ui.horizontal(|ui| {
                choose(ui, "redeem", "内有效", &mut self.redeem, &REDEEM);
                ui.add_space(6.0);
                choose(ui, "session", "后自动结束", &mut self.session, &SESSION);
            });
            if panel::device_action(ui, Icon::Ticket, "生成协助码", ActionTone::Primary, !busy).clicked() {
                let permissions = if self.preset == "custom" { self.custom } else {
                    PRESETS.iter().find(|(key, _, _)| *key == self.preset).map_or(Rights::ASSIST, |(_, _, rights)| *rights)
                };
                let recipient = std::mem::take(&mut self.recipient);
                self.send(json!({ "type": "invite", "permissions": permissions.json(), "recipient": recipient,
                    "redeemMinutes": self.redeem, "sessionMinutes": self.session }));
            }
        });
        let created = &state["created"];
        if created.is_object() {
            ui.add_space(10.0);
            panel::card(ui, true, |ui| {
                let code = text(created, "code");
                ui.label(RichText::new(code).monospace().size(20.0).strong().color(colors.ink));
                line(ui, 30.0, |ui| {
                    if panel::link_action(ui, "复制", ActionTone::Primary, true).clicked() {
                        ui.ctx().copy_text(code.to_owned());
                    }
                    if panel::link_action(ui, "复制给 AI 的话", ActionTone::Secondary, true).clicked() {
                        ui.ctx().copy_text(format!("请用灵栖的 link_assist 工具，以一次性协助码 {code} 连接我的电脑，帮我排查问题。"));
                    }
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if panel::link_action(ui, "关闭", ActionTone::Secondary, true).clicked() {
                            self.send(json!({ "type": "dismiss" }));
                        }
                    });
                });
                let only = created["recipient"].as_str().map(|email| format!("只能由 {email} 的灵栖使用，对方在「我的设备」里能直接看到；")).unwrap_or_default();
                ui.label(RichText::new(format!("只显示这一次。{only}对方在灵栖「我的设备 → 连接协助」里填写，或交给 AI 用；{}，连上后最长 {} 分钟。",
                    until(created["redeemBy"].as_u64()), created["sessionMinutes"].as_u64().unwrap_or(120))).weak().size(12.0));
            });
        }
    }

    fn invites(&mut self, ui: &mut Ui, state: &Value, busy: bool) {
        let colors = Palette::get(ui);
        let invites = state["invites"].as_array().cloned().unwrap_or_default();
        panel::section(ui, &format!("未使用的协助码 · {}", invites.len()));
        if invites.is_empty() {
            ui.label(RichText::new("没有未使用的协助码。").weak().size(12.0));
        }
        for invite in &invites {
            let id = text(invite, "id").to_owned();
            line(ui, 44.0, |ui| {
                let (rect, _) = ui.allocate_exact_size(egui::vec2(20.0, 20.0), egui::Sense::hover());
                panel::paint_icon(ui, Icon::Ticket, rect.center(), colors.muted);
                text_block(ui, 130.0, RichText::new(invite["recipient"].as_str().unwrap_or("任何人都能用")).color(colors.ink),
                    RichText::new(format!("{} · {}", rights(&invite["permissions"]), until(invite["redeemBy"].as_u64()))).weak().size(12.0));
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if self.confirm.as_deref() == Some(id.as_str()) {
                        if panel::link_action(ui, "取消", ActionTone::Secondary, true).clicked() {
                            self.confirm = None;
                        }
                        if panel::link_action(ui, "确认作废", ActionTone::Destructive, !busy).clicked() {
                            self.confirm = None;
                            self.send(json!({ "type": "withdraw", "id": id }));
                        }
                    } else if panel::link_action(ui, "作废", ActionTone::Secondary, !busy).clicked() {
                        self.confirm = Some(id.clone());
                    }
                });
            });
        }
    }
}

/// This computer's device code, large enough to read out over the phone.
fn code_block(ui: &mut Ui, state: &Value) {
    let colors = Palette::get(ui);
    ui.label(RichText::new("本机设备码").weak().size(12.0));
    line(ui, 40.0, |ui| {
        let code = text(state, "codeText");
        ui.label(RichText::new(code).monospace().size(26.0).strong().color(colors.ink));
        if panel::link_action(ui, "复制", ActionTone::Secondary, true).clicked() {
            ui.ctx().copy_text(code.replace(' ', ""));
        }
    });
}

/// Who connects: their device name, and what they are (AI, a guest, an invited account).
pub(crate) fn who(controller: &Value) -> String {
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

/// A title over a detail, each cut short to leave `reserve` for what follows on the line.
fn text_block(ui: &mut Ui, reserve: f32, title: RichText, detail: RichText) {
    let width = (ui.available_width() - reserve).max(80.0);
    ui.allocate_ui_with_layout(egui::vec2(width, 40.0), Layout::top_down(Align::Min), |ui| {
        ui.set_width(width);
        ui.add(egui::Label::new(title).truncate());
        ui.add(egui::Label::new(detail).truncate());
    });
}

/// A choice of minutes, read with its label after it (“1 小时 内有效”).
fn choose(ui: &mut Ui, id: &str, label: &str, value: &mut u32, options: &[(u32, &str)]) {
    let selected = options.iter().find(|(minutes, _)| minutes == value).map_or("", |(_, text)| text);
    egui::ComboBox::new(("assist-choose", id), RichText::new(label).weak().size(12.0)).selected_text(selected).width(80.0).show_ui(ui, |ui| {
        for (minutes, text) in options {
            ui.selectable_value(value, *minutes, *text);
        }
    });
}

/// A setting: its label on the left, its control on the right.
fn row(ui: &mut Ui, label: &str, trailing: impl FnOnce(&mut Ui)) {
    let colors = Palette::get(ui);
    line(ui, 40.0, |ui| {
        ui.label(RichText::new(label).color(colors.ink).size(13.0));
        ui.with_layout(Layout::right_to_left(Align::Center), trailing);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    pub(crate) fn texts(state: Value, width: f32) -> Vec<String> {
        let ctx = egui::Context::default();
        let mut page = Assist::default();
        page.line(state);
        let output = ctx.run_ui(egui::RawInput { screen_rect: Some(egui::Rect::from_min_size(egui::Pos2::ZERO, egui::vec2(width, 1400.0))), ..Default::default() }, |ui| page.draw(ui));
        let mut texts = Vec::new();
        for shape in output.shapes {
            if let egui::Shape::Text(text) = shape.shape {
                texts.push(text.galley.text().to_owned());
            }
        }
        texts
    }

    #[test]
    fn the_page_shows_the_code_the_request_and_who_assists() {
        let now = now_ms();
        let state = json!({ "type": "state", "available": true, "code": "482913576", "codeText": "482 913 576", "passwordText": "k7m2px",
            "enabled": true, "confirm": true, "permissions": { "mode": "control", "files": true, "commands": false, "agents": false },
            "password": { "state": "set", "ready": true },
            "request": { "id": "r", "controller": { "name": "MacBook", "kind": "person", "guest": true }, "permissions": { "mode": "control", "files": true },
                "source": "password", "expiresAt": now + 20_000 },
            "sessions": [{ "grantId": "g", "controller": { "name": "HOME-PC-claude-code", "kind": "agent", "guest": false },
                "permissions": { "mode": "control", "files": true, "commands": true, "agents": true }, "endsAt": now + 90 * 60_000 }],
            "invites": [{ "id": "i", "recipient": "bob@example.test", "permissions": { "mode": "view" }, "redeemBy": now + 3_600_000 }],
            "created": { "code": "abcde-fghjk-mnpqr-stuvw", "redeemBy": now + 3_600_000, "sessionMinutes": 120 } });
        let texts = texts(state, 560.0);
        for expected in ["482 913 576", "••••••", "MacBook（未登录） 请求连接这台电脑", "允许", "拒绝", "HOME-PC-claude-code（AI）",
            "结束协助", "连接前需要我确认", "abcde-fghjk-mnpqr-stuvw", "复制给 AI 的话", "bob@example.test"] {
            assert!(texts.iter().any(|text| text.contains(expected)), "{expected} missing in {texts:?}");
        }
        assert!(!texts.iter().any(|text| text.contains("k7m2px")), "the password shows only when asked");
    }

    #[test]
    fn an_earlier_server_says_so() {
        let texts = texts(json!({ "type": "state", "available": false, "unsupported": true }), 560.0);
        assert!(texts.iter().any(|text| text.contains("还不支持远程协助")));
    }
}
