//! Installed browser profiles and the linxiq extension in each, inside the device panel; and the Agent browsers
//! (agent-browsers.js): browser profiles of their own that linxiq keeps for Agents, which the person creates, opens
//! (to sign in) and removes here.
use crate::manage::{divider, feedback, line};
use crate::panel_style::{self as panel, ActionTone, Icon, Palette, Tone};
use crate::stream::emit;
use egui::{Align, Layout, RichText};
use serde_json::{json, Value};

#[derive(Default)]
pub struct Browsers {
    state: Option<Value>,
    /// The name typed for a new Agent browser.
    name: String,
    /// The Agent browser whose removal waits for a second click.
    confirm: Option<String>,
    network_id: Option<String>,
    network_mode: String,
    network_url: String,
    network_item: String,
}

impl Browsers {
    pub fn line(&mut self, message: Value) {
        if message["type"] == "state" {
            self.state = Some(message);
        }
    }

    pub fn draw(&mut self, ui: &mut egui::Ui) {
        let mut send: Option<Value> = None;
        let Some(state) = self.state.as_ref() else {
            ui.add_space(12.0);
            ui.spinner();
            return;
        };
        let state = &state.clone();
        let colors = Palette::get(ui);
        let busy = state["busy"].is_string();
        ui.push_id("browsers_page", |ui| {
            feedback(ui, state);
            let browsers = state["browsers"].as_array().cloned().unwrap_or_default();
            let shipped = state["shipped"].as_str().unwrap_or("");
            let profiles = browsers.iter().map(|b| b["profiles"].as_array().map_or(0, Vec::len)).sum::<usize>();
            line(ui, 30.0, |ui| {
                ui.label(RichText::new(format!("{profiles} 个浏览器用户 · 扩展 {shipped}")).weak().size(13.0));
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if panel::link_action(ui, "刷新", ActionTone::Secondary, !busy).clicked() { send = Some(json!({ "type": "refresh" })); }
                });
            });
            ui.add_space(4.0);
            panel::card(ui, false, |ui| {
                if browsers.is_empty() { ui.label(RichText::new("没有找到 Chrome、Edge 等 Chromium 内核的浏览器").weak()); }
                let mut first = true;
                for browser in &browsers {
                    for profile in browser["profiles"].as_array().cloned().unwrap_or_default() {
                        if !first { divider(ui); }
                        first = false;
                        let connected = profile["connected"].as_bool() == Some(true);
                        let installed = profile["installed"].as_bool() == Some(true);
                        let ours = profile["byLinxiq"].as_bool() == Some(true);
                        let version = profile["version"].as_str().unwrap_or("");
                        line(ui, 40.0, |ui| {
                            panel::tile(ui, Icon::Browser, connected);
                            ui.label(RichText::new(browser["name"].as_str().unwrap_or("")).color(colors.ink).strong());
                            ui.label(RichText::new(profile["name"].as_str().unwrap_or("")).weak());
                            match (connected, installed, ours) {
                                (true, _, _) => panel::chip(ui, &format!("已接入 · 扩展 {version}"), Tone::Success),
                                (false, true, true) => panel::chip(ui, "已安装 · 浏览器没在运行", Tone::Neutral),
                                (false, true, false) => panel::chip(ui, "旧版扩展，需要重新安装", Tone::Warning),
                                _ => panel::chip(ui, "未安装", Tone::Neutral),
                            };
                            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                let current = connected && version == shipped;
                                let clicked = if current {
                                    panel::link_action(ui, "重新安装", ActionTone::Secondary, !busy).clicked()
                                } else {
                                    let label = if installed && ours { "更新" } else { "安装" };
                                    panel::device_action(ui, Icon::Browser, label, ActionTone::Primary, !busy).clicked()
                                };
                                if clicked {
                                    send = Some(json!({ "type": "install", "brand": browser["brand"], "profile": profile["dir"], "profileName": profile["name"] }));
                                }
                            });
                        });
                    }
                }
            });
            self.agent_browsers(ui, state, busy, &mut send);
            script_grants(ui, state, busy, &mut send);
        });
        if let Some(message) = send {
            emit(json!({ "type": "panel-action", "tab": "browsers", "data": message }));
        }
    }

    /// The Agent browsers: each with 打开 and 删除 (a second click confirms, its sign-ins go with it), and a new one.
    fn agent_browsers(&mut self, ui: &mut egui::Ui, state: &Value, busy: bool, send: &mut Option<Value>) {
        let colors = Palette::get(ui);
        panel::section(ui, "Agent 专用浏览器");
        ui.label(RichText::new("各自独立的登录，每个 Agent 在里面开自己的窗口。删除会连同里面的登录一起删掉。").weak().size(12.0));
        ui.add_space(4.0);
        let agents = state["agentBrowsers"].as_array().cloned().unwrap_or_default();
        panel::card(ui, false, |ui| {
            if agents.is_empty() {
                line(ui, 32.0, |ui| { ui.label(RichText::new("还没有。Agent 需要时会新建，你也可以在下面新建。").weak()); });
            }
            for agent in &agents {
                let id = agent["id"].as_str().unwrap_or("").to_string();
                let running = agent["running"].as_bool() == Some(true);
                let brand = if agent["brand"] == "chrome" { "Chrome" } else { "Edge" };
                line(ui, 40.0, |ui| {
                    panel::tile(ui, Icon::Browser, running);
                    ui.label(RichText::new(agent["name"].as_str().unwrap_or("")).color(colors.ink).strong());
                    if running { panel::chip(ui, &format!("{brand} · 运行中"), Tone::Success); } else { panel::chip(ui, &format!("{brand} · 未运行"), Tone::Neutral); }
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if self.confirm.as_deref() == Some(id.as_str()) {
                            if panel::link_action(ui, "取消", ActionTone::Secondary, true).clicked() { self.confirm = None; }
                            if panel::link_action(ui, "确认删除（登录一起删掉）", ActionTone::Destructive, !busy).clicked() {
                                *send = Some(json!({ "type": "agent-remove", "name": id }));
                                self.confirm = None;
                            }
                        } else {
                            if panel::link_action(ui, "删除", ActionTone::Destructive, !busy && !running).clicked() { self.confirm = Some(id.clone()); }
                            if panel::link_action(ui, "打开", ActionTone::Primary, !busy).clicked() {
                                *send = Some(json!({ "type": "agent-open", "name": id }));
                            }
                            if panel::link_action(ui, "网络", ActionTone::Secondary, !busy).clicked() {
                                self.network_id = Some(id.clone());
                                self.network_mode = agent["network"]["mode"].as_str().unwrap_or("system").into();
                                self.network_url = agent["network"]["url"].as_str().unwrap_or("").into();
                                self.network_item = agent["network"]["secret"].as_str().unwrap_or("").into();
                            }
                        }
                    });
                });
                if let Some(ip) = agent["exit"]["ip"].as_str() {
                    ui.label(RichText::new(format!("出口 {ip} · {}", agent["exit"]["region"].as_str().unwrap_or("地区未知"))).weak().size(12.0));
                }
                if self.network_id.as_deref() == Some(id.as_str()) {
                    ui.push_id(("network", &id), |ui| {
                        ui.horizontal_wrapped(|ui| {
                            for (value, label) in [("system", "跟随系统"), ("direct", "直连"), ("proxy", "代理")] {
                                ui.selectable_value(&mut self.network_mode, value.to_string(), label);
                            }
                        });
                        if self.network_mode == "proxy" {
                            ui.horizontal_wrapped(|ui| {
                                panel::field(ui, &mut self.network_url, "代理地址（http:// 或 socks5://）", 240.0, false, !busy);
                                panel::field(ui, &mut self.network_item, "保险箱代理条目（可选）", 180.0, false, !busy);
                            });
                        }
                        ui.horizontal(|ui| {
                            if panel::link_action(ui, "取消", ActionTone::Secondary, !busy).clicked() { self.network_id = None; }
                            if panel::link_action(ui, "保存网络设置", ActionTone::Primary, !busy).clicked() {
                                *send = Some(json!({ "type": "agent-network", "name": id,
                                    "network": { "mode": self.network_mode, "url": self.network_url.trim(), "secret": self.network_item.trim() } }));
                                self.network_id = None;
                            }
                        });
                    });
                }
                if let Some(signins) = agent["signins"].as_array() {
                    for signin in signins {
                        let Some(site) = signin["site"].as_str() else { continue; };
                        ui.horizontal_wrapped(|ui| {
                            ui.label(RichText::new(site).weak().size(12.0));
                            let label = if signin["revoking"] == true { "重试清除" } else { "收回登录" };
                            if panel::link_action(ui, label, ActionTone::Destructive, !busy).clicked() {
                                *send = Some(json!({ "type": "agent-revoke-signin", "name": id, "site": site }));
                            }
                        });
                    }
                }
                divider(ui);
            }
            line(ui, 40.0, |ui| {
                panel::field(ui, &mut self.name, "新的名称，比如 小红书", 200.0, false, !busy);
                let name = self.name.trim().to_string();
                if panel::device_action(ui, Icon::Browser, "新建", ActionTone::Primary, !busy && !name.is_empty()).clicked() {
                    *send = Some(json!({ "type": "agent-create", "name": name }));
                    self.name.clear();
                }
            });
        });
    }
}

/// Script grants: an Agent the person allowed to run page scripts on a site of their own browsers. 收回 has it asked
/// again before its next script there. Hidden when there are none.
fn script_grants(ui: &mut egui::Ui, state: &Value, busy: bool, send: &mut Option<Value>) {
    let grants = state["scriptGrants"].as_array().cloned().unwrap_or_default();
    if grants.is_empty() { return; }
    let colors = Palette::get(ui);
    panel::section(ui, "脚本授权");
    panel::card(ui, false, |ui| {
        let mut first = true;
        for grant in &grants {
            let (Some(agent), Some(host)) = (grant["agent"].as_str(), grant["host"].as_str()) else { continue; };
            if !first { divider(ui); }
            first = false;
            line(ui, 36.0, |ui| {
                ui.label(RichText::new(agent).color(colors.ink).strong());
                ui.label(RichText::new(host).weak());
                let day = grant["at"].as_str().and_then(|at| at.get(5..10)).unwrap_or("");
                if !day.is_empty() { ui.label(RichText::new(format!("{day} 允许")).weak().size(12.0)); }
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if panel::link_action(ui, "收回", ActionTone::Destructive, !busy).clicked() {
                        *send = Some(json!({ "type": "script-revoke", "agent": agent, "host": host }));
                    }
                });
            });
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn texts(state: Value) -> Vec<String> {
        let mut page = Browsers::default();
        page.line(state);
        let context = egui::Context::default();
        let output = context.run_ui(egui::RawInput {
            screen_rect: Some(egui::Rect::from_min_size(egui::Pos2::ZERO, egui::vec2(560.0, 1200.0))),
            ..Default::default()
        }, |ui| page.draw(ui));
        output.shapes.iter().filter_map(|clipped| match &clipped.shape {
            egui::epaint::Shape::Text(text) => Some(text.galley.text().to_owned()),
            _ => None,
        }).collect()
    }

    #[test]
    fn script_grants_list_each_with_a_revoke_and_hide_when_none() {
        let base = json!({ "type": "state", "shipped": "0.10.23", "browsers": [], "agentBrowsers": [] });
        let shown = texts(base.clone());
        assert!(!shown.iter().any(|text| text == "脚本授权"), "{shown:?}");
        let mut state = base;
        state["scriptGrants"] = json!([
            { "agent": "MacBook · Claude Code", "host": "example.com", "at": "2026-12-14T21:30:00.000Z", "by": "网页" },
            { "agent": "DESK-PC · Codex", "host": "github.com", "at": "2026-12-13T08:00:00.000Z" }]);
        let shown = texts(state);
        for expected in ["脚本授权", "MacBook · Claude Code", "example.com", "12-14 允许", "DESK-PC · Codex", "github.com"] {
            assert!(shown.iter().any(|text| text == expected), "missing {expected}: {shown:?}");
        }
        assert_eq!(shown.iter().filter(|text| *text == "收回").count(), 2, "{shown:?}");
    }
}

