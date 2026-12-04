//! Installed browser profiles and the linxiq extension in each, inside the device panel.
use crate::manage::{divider, feedback, line};
use crate::panel_style::{self as panel, ActionTone, Icon, Palette, Tone};
use crate::stream::emit;
use egui::{Align, Layout, RichText};
use serde_json::{json, Value};

#[derive(Default)]
pub struct Browsers {
    state: Option<Value>,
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
        });
        if let Some(message) = send {
            emit(json!({ "type": "panel-action", "tab": "browsers", "data": message }));
        }
    }
}
