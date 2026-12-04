//! Installed browser profiles and optional login sync inside the device panel.
use crate::manage::{divider, feedback, line};
use crate::panel_style::{self as panel, ActionTone, Icon, Palette, Tone};
use crate::stream::emit;
use egui::{Align, Layout, RichText};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

#[derive(Default)]
pub struct Browsers {
    state: Option<Value>,
    ticks: HashMap<String, HashSet<String>>,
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
        let ticks = &mut self.ticks;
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
                if browsers.is_empty() { ui.label(RichText::new("没有找到 Chrome、Edge 等 Chromium 内核的浏览器。").weak()); }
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
            ui.add_space(4.0);
            ui.label(RichText::new("安装会打开该浏览器的扩展页，打开开发者模式并加载灵栖扩展，约半分钟，期间请不要动鼠标键盘。").weak().size(12.0));

            panel::section(ui, "登录同步");
            ui.label(RichText::new("看各个浏览器里是否已登录这些网站；勾选后把登录信息复制到其他浏览器（只在这台电脑上复制）。").weak().size(12.0));
            ui.add_space(4.0);
            let connected = state["connected"].as_array().cloned().unwrap_or_default();
            let ids: Vec<(String, String)> = connected.iter().map(|b| (b["id"].as_str().unwrap_or("").to_string(), b["name"].as_str().unwrap_or("").to_string())).collect();
            if ids.len() < 2 {
                ui.label(RichText::new("至少要有两个已接入的浏览器才能同步。").color(colors.warning).size(12.0));
            }
            let sites = state["sites"].as_array().cloned().unwrap_or_default();
            panel::card(ui, false, |ui| {
                egui::Grid::new("sites").num_columns(ids.len() + 2).min_col_width(72.0).spacing(egui::vec2(18.0, 10.0)).show(ui, |ui| {
                    ui.label(RichText::new("网站").weak().size(12.0));
                    for (_, name) in &ids { ui.label(RichText::new(name).weak().size(12.0)); }
                    ui.label(RichText::new("同步").weak().size(12.0));
                    ui.end_row();
                    for item in &sites {
                        let site = item["site"].as_str().unwrap_or("").to_string();
                        ui.label(RichText::new(item["label"].as_str().unwrap_or("")).color(colors.ink)).on_hover_text(&site);
                        let count = |id: &str| item["has"][id].as_u64().unwrap_or(0);
                        for (id, _) in &ids {
                            if count(id) > 0 { panel::chip(ui, "已登录", Tone::Success); } else { panel::chip(ui, "未登录", Tone::Neutral); }
                        }
                        // From the browser with the most of it, to the ones ticked (a target that has it is overwritten).
                        let source = ids.iter().filter(|(id, _)| count(id) > 0).max_by_key(|(id, _)| count(id)).map(|(id, _)| id.clone());
                        ui.horizontal_wrapped(|ui| {
                            let Some(from) = &source else { ui.label(RichText::new("—").weak()); return };
                            let chosen = ticks.entry(site.clone()).or_default();
                            for (id, name) in ids.iter().filter(|(id, _)| id != from) {
                                let mut on = chosen.contains(id);
                                let text = if count(id) > 0 { format!("到 {name}（会覆盖）") } else { format!("到 {name}") };
                                if ui.checkbox(&mut on, text).changed() { if on { chosen.insert(id.clone()); } else { chosen.remove(id); } }
                            }
                            if !chosen.is_empty() && panel::link_action(ui, "同步", ActionTone::Primary, !busy).clicked() {
                                send = Some(json!({ "type": "sync", "site": site, "from": from, "to": chosen.iter().cloned().collect::<Vec<_>>() }));
                                chosen.clear();
                            }
                        });
                        ui.end_row();
                    }
                });
            });
        });
        if let Some(message) = send {
            emit(json!({ "type": "panel-action", "tab": "browsers", "data": message }));
        }
    }
}
