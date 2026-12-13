//! The account notebook (账号记事本, conventions-window.js; the usage conventions merged into it): what the person wants
//! all their AIs to know — general preferences, which task goes where, their servers, what each computer and browser is
//! for — and the Agents' proposals waiting for the person. Changes made here are the person's (an Agent cannot operate
//! linxiq's windows); an Agent's proposal is also asked on the account, where they allow it with a click.
use crate::manage::{divider, feedback, line};
use crate::panel_style::{self as panel, ActionTone, Icon, Palette, Tone};
use crate::stream::emit;
use egui::{Align, Layout, RichText};
use serde_json::{json, Value};

const KINDS: [(&str, &str); 5] = [("general", "通用偏好"), ("task", "任务去哪"), ("server", "服务器"), ("computer", "电脑"), ("browser", "浏览器")];

#[derive(Default)]
pub struct Conventions {
    state: Option<Value>,
    /// The new convention: its kind (KINDS), the computer or browser it is about, its text.
    kind: usize,
    target: String,
    text: String,
    /// The convention whose removal waits for a second click.
    confirm: Option<String>,
}

/// "通用偏好", "任务去哪", "电脑 HOME-PC", "浏览器 HOME-PC/Edge".
fn scope_label(scope: &str) -> String {
    if let Some(name) = scope.strip_prefix("computer:") { return format!("电脑 {name}") }
    if let Some(name) = scope.strip_prefix("browser:") { return format!("浏览器 {name}") }
    KINDS.iter().find(|(key, _)| *key == scope).map_or(scope.to_string(), |(_, label)| label.to_string())
}

impl Conventions {
    pub fn line(&mut self, message: Value) {
        if message["type"] == "state" {
            self.state = Some(message);
        }
    }

    pub fn draw(&mut self, ui: &mut egui::Ui) {
        let Some(state) = self.state.clone() else {
            ui.add_space(12.0);
            ui.spinner();
            return;
        };
        let colors = Palette::get(ui);
        let busy = state["busy"].is_string();
        let can = state["canApprove"] == true;
        let mut send: Option<Value> = None;
        ui.push_id("conventions_page", |ui| {
            feedback(ui, &state);
            let entries = state["entries"].as_array().cloned().unwrap_or_default();
            let proposals = state["proposals"].as_array().cloned().unwrap_or_default();
            line(ui, 30.0, |ui| {
                ui.label(RichText::new(format!("{} 条 · 在你的灵栖电脑之间加密同步，服务器看不到", entries.len())).weak().size(13.0));
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if panel::link_action(ui, "刷新", ActionTone::Secondary, !busy).clicked() { send = Some(json!({ "type": "refresh" })); }
                });
            });
            let hint = if !can { "这台电脑上只能查看。" }
                else { "你所有的 AI 连上灵栖时都会读到这里记的共识，包括你登记的服务器（地址、端口、用户名，不记密码和钥匙）。只有你能在这里修改；Agent 的提议会推到你的账号上，在「权限」或这里点确认才生效。" };
            ui.label(RichText::new(hint).weak().size(12.0));

            if !proposals.is_empty() {
                panel::section(ui, &format!("待你确认（{}）", proposals.len()));
                panel::card(ui, true, |ui| {
                    for (index, proposal) in proposals.iter().enumerate() {
                        if index > 0 { divider(ui); }
                        let change = &proposal["change"];
                        let action = match change["kind"].as_str() { Some("remove") => "删除", Some("edit") => "修改", _ => "新增" };
                        line(ui, 40.0, |ui| {
                            panel::tile(ui, Icon::Agent, true);
                            ui.vertical(|ui| {
                                ui.label(RichText::new(format!("{} 提议{action}（{}）", proposal["by"].as_str().unwrap_or("Agent"), scope_label(change["scope"].as_str().unwrap_or("")))).weak().size(12.0));
                                ui.label(RichText::new(change["text"].as_str().unwrap_or("")).color(colors.ink).strong());
                                if let Some(reason) = proposal["reason"].as_str().filter(|reason| !reason.is_empty()) {
                                    ui.label(RichText::new(format!("理由：{reason}")).weak().size(12.0));
                                }
                            });
                            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                let id = proposal["id"].clone();
                                if panel::device_action(ui, Icon::Check, "确认", ActionTone::Primary, can && !busy).clicked() { send = Some(json!({ "type": "decide", "id": id, "approve": true })); }
                                if panel::link_action(ui, "拒绝", ActionTone::Secondary, !busy).clicked() { send = Some(json!({ "type": "decide", "id": id, "approve": false })); }
                            });
                        });
                    }
                });
            }

            panel::section(ui, "记事本");
            panel::card(ui, false, |ui| {
                if entries.is_empty() {
                    line(ui, 32.0, |ui| { ui.label(RichText::new("还没有。在下面新增，或者对 Agent 说出你的习惯（比如“以后小红书都用家里那台电脑的 Agent·小红书”），它会提议给你确认。").weak()); });
                }
                let mut last_scope = String::new();
                for entry in &entries {
                    let scope = entry["scope"].as_str().unwrap_or("").to_string();
                    let id = entry["id"].as_str().unwrap_or("").to_string();
                    if scope != last_scope {
                        if !last_scope.is_empty() { divider(ui); }
                        ui.label(RichText::new(scope_label(&scope)).weak().size(12.0).strong());
                        last_scope = scope.clone();
                    }
                    line(ui, 34.0, |ui| {
                        ui.label(RichText::new(entry["text"].as_str().unwrap_or("")).color(colors.ink));
                        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                            if self.confirm.as_deref() == Some(id.as_str()) {
                                if panel::link_action(ui, "取消", ActionTone::Secondary, true).clicked() { self.confirm = None; }
                                if panel::link_action(ui, "确认删除", ActionTone::Destructive, can && !busy).clicked() {
                                    send = Some(json!({ "type": "remove", "id": id }));
                                    self.confirm = None;
                                }
                            } else if panel::link_action(ui, "删除", ActionTone::Destructive, can && !busy).clicked() {
                                self.confirm = Some(id.clone());
                            }
                            if let Some(by) = entry["by"].as_str() { panel::chip(ui, by, Tone::Neutral); }
                        });
                    });
                }
            });

            panel::section(ui, "新增");
            panel::card(ui, false, |ui| {
                line(ui, 40.0, |ui| {
                    egui::ComboBox::new("convention_kind", "类别").selected_text(KINDS[self.kind].1).show_ui(ui, |ui| {
                        for (index, (_, label)) in KINDS.iter().enumerate() { ui.selectable_value(&mut self.kind, index, *label); }
                    });
                    let hint = match KINDS[self.kind].0 { "computer" => Some("电脑名，比如 HOME-PC"), "browser" => Some("电脑/浏览器，比如 HOME-PC/Edge"), _ => None };
                    if let Some(hint) = hint { panel::field(ui, &mut self.target, hint, 180.0, false, can && !busy); }
                });
                line(ui, 40.0, |ui| {
                    let placeholder = if KINDS[self.kind].0 == "server" { "服务器，比如：hk-relay 203.0.113.10 端口 22 用户 root，中转用" } else { "内容，比如：付款、发布、删除前先问我" };
                    panel::field(ui, &mut self.text, placeholder, 360.0, false, can && !busy);
                    let kind = KINDS[self.kind].0;
                    let target = self.target.trim().to_string();
                    let text = self.text.trim().to_string();
                    let ready = !text.is_empty() && (matches!(kind, "general" | "task" | "server") || !target.is_empty());
                    if panel::device_action(ui, Icon::Check, "保存", ActionTone::Primary, can && !busy && ready).clicked() {
                        let scope = if matches!(kind, "general" | "task" | "server") { kind.to_string() } else { format!("{kind}:{target}") };
                        send = Some(json!({ "type": "save", "scope": scope, "text": text }));
                        self.text.clear();
                    }
                });
            });
        });
        if let Some(message) = send {
            emit(json!({ "type": "panel-action", "tab": "conventions", "data": message }));
        }
    }
}
