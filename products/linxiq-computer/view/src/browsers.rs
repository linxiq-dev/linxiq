//! Installed browser profiles and optional login sync inside the device panel.
use crate::stream::emit;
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
            ui.spinner();
            return;
        };
        let ticks = &mut self.ticks;
        let busy = state["busy"].as_str();
        if let Some(text) = busy {
            ui.horizontal(|ui| {
                ui.spinner();
                ui.label(text);
            });
        }
        if let Some(text) = state["error"].as_str() {
            ui.colored_label(ui.visuals().error_fg_color, text);
        } else if let Some(text) = state["notice"].as_str() {
            ui.label(text);
        }
        ui.push_id("browsers_page", |ui| {
            let shipped = state["shipped"].as_str().unwrap_or("");
            let browsers = state["browsers"].as_array().cloned().unwrap_or_default();
            if browsers.is_empty() { ui.label(egui::RichText::new("没有找到 Chrome、Edge 等 Chromium 内核的浏览器。").weak()); }
            egui::Grid::new("browsers").num_columns(3).spacing(egui::vec2(16.0, 8.0)).striped(true).show(ui, |ui| {
                for browser in &browsers {
                    for profile in browser["profiles"].as_array().cloned().unwrap_or_default() {
                        let name = format!("{} · {}", browser["name"].as_str().unwrap_or(""), profile["name"].as_str().unwrap_or(""));
                        ui.label(egui::RichText::new(name).strong());
                        let connected = profile["connected"].as_bool() == Some(true);
                        let installed = profile["installed"].as_bool() == Some(true);
                        let ours = profile["byLinxiq"].as_bool() == Some(true);
                        let status = if connected { format!("已接入 · 扩展 {}", profile["version"].as_str().unwrap_or("")) }
                            else if installed && ours { "已安装 · 浏览器没在运行".to_string() }
                            else if installed { "装的是旧版扩展，需要重新安装".to_string() }
                            else { "未安装".to_string() };
                        let color = if connected { egui::Color32::from_rgb(52, 160, 80) } else { ui.visuals().weak_text_color() };
                        ui.colored_label(color, status);
                        let label = if connected && profile["version"].as_str() == Some(shipped) { "重新安装" } else if installed && ours { "更新" } else { "安装" };
                        if ui.add_enabled(busy.is_none(), egui::Button::new(label)).clicked() {
                            send = Some(json!({ "type": "install", "brand": browser["brand"], "profile": profile["dir"], "profileName": profile["name"] }));
                        }
                        ui.end_row();
                    }
                }
            });
            ui.add_space(4.0);
            ui.label(egui::RichText::new("安装会打开该浏览器的扩展页，打开开发者模式并加载 linxiq 扩展，约半分钟，期间请不要动鼠标键盘。").weak().small());
            ui.add_space(16.0);
            ui.label(egui::RichText::new("登录同步").size(16.0).strong());
            ui.label(egui::RichText::new("看各个浏览器里是否已登录这些网站；勾选后把登录信息复制到其他浏览器（只在这台电脑上复制）。").weak());
            ui.add_space(6.0);
            let connected = state["connected"].as_array().cloned().unwrap_or_default();
            if connected.len() < 2 { ui.label(egui::RichText::new("至少要有两个已接入的浏览器才能同步。").weak()); }
            let sites = state["sites"].as_array().cloned().unwrap_or_default();
            let ids: Vec<(String, String)> = connected.iter().map(|b| (b["id"].as_str().unwrap_or("").to_string(), b["name"].as_str().unwrap_or("").to_string())).collect();
            let green = egui::Color32::from_rgb(52, 160, 80);
            egui::Grid::new("sites").num_columns(ids.len() + 2).min_col_width(64.0).spacing(egui::vec2(18.0, 8.0)).striped(true).show(ui, |ui| {
                ui.label(egui::RichText::new("网站").weak());
                for (_, name) in &ids { ui.label(egui::RichText::new(name).weak()); }
                ui.label(egui::RichText::new("同步").weak());
                ui.end_row();
                for item in &sites {
                    let site = item["site"].as_str().unwrap_or("").to_string();
                    ui.label(item["label"].as_str().unwrap_or("")).on_hover_text(&site);
                    let count = |id: &str| item["has"][id].as_u64().unwrap_or(0);
                    for (id, _) in &ids {
                        if count(id) > 0 { ui.colored_label(green, "已登录"); } else { ui.colored_label(ui.visuals().weak_text_color(), "未登录"); }
                    }
                    // From the browser with the most of it, to the ones ticked (a target that has it is overwritten).
                    let source = ids.iter().filter(|(id, _)| count(id) > 0).max_by_key(|(id, _)| count(id)).map(|(id, _)| id.clone());
                    ui.horizontal_wrapped(|ui| {
                        let Some(from) = &source else { ui.label(egui::RichText::new("—").weak()); return };
                        let chosen = ticks.entry(site.clone()).or_default();
                        for (id, name) in ids.iter().filter(|(id, _)| id != from) {
                            let mut on = chosen.contains(id);
                            let text = if count(id) > 0 { format!("到 {name}（会覆盖）") } else { format!("到 {name}") };
                            if ui.checkbox(&mut on, text).changed() { if on { chosen.insert(id.clone()); } else { chosen.remove(id); } }
                        }
                        if !chosen.is_empty() && ui.add_enabled(busy.is_none(), egui::Button::new("同步")).clicked() {
                            send = Some(json!({ "type": "sync", "site": site, "from": from, "to": chosen.iter().cloned().collect::<Vec<_>>() }));
                            chosen.clear();
                        }
                    });
                    ui.end_row();
                }
            });

            ui.add_space(10.0);
            if ui.add_enabled(busy.is_none(), egui::Button::new("刷新")).clicked() { send = Some(json!({ "type": "refresh" })); }
        });
        if let Some(message) = send {
            emit(json!({ "type": "panel-action", "tab": "browsers", "data": message }));
        }
    }
}
