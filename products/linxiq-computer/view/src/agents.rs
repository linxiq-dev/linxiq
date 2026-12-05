//! Agent 接入, inside the device panel (agents-window.js): the Agents on this computer with linxiq's MCP server and
//! skill in each, the setup for an Agent not listed, the words that have an AI set itself up, and Jev 增强.
use crate::manage::{divider, feedback, line};
use crate::panel_style::{self as panel, ActionTone, Icon, Palette, Tone};
use crate::stream::emit;
use egui::{Align, Layout, RichText};
use serde_json::{json, Value};

#[derive(Default)]
pub struct Agents {
    state: Option<Value>,
    /// A Jev API key being typed (never shown back: the page only says where the key comes from).
    key: String,
}

/// An Agent worth a row: found on this computer, or linxiq is (still) in it.
fn shown(agent: &Value) -> bool {
    agent["detected"] == true
        || !matches!(agent["mcp"]["state"].as_str(), Some("missing") | Some("manual"))
        || agent["skills"].as_array().is_some_and(|skills| skills.iter().any(|skill| skill["state"] != "missing"))
}

fn key_source(jev: &Value) -> String {
    let detail = jev["key"]["detail"].as_str().unwrap_or("");
    match jev["key"]["source"].as_str() {
        Some("env") => format!("环境变量 {detail}"),
        Some("env-file") => format!("JEV_API_KEY_FILE：{detail}"),
        Some("file") => "灵栖的密钥文件".into(),
        Some("dsh") => "DSH 的设置".into(),
        _ => "没有".into(),
    }
}

impl Agents {
    pub fn line(&mut self, message: Value) {
        if message["type"] == "state" {
            self.state = Some(message);
        }
    }

    pub fn draw(&mut self, ui: &mut egui::Ui) {
        let mut send: Option<Value> = None;
        let Some(state) = self.state.clone() else {
            ui.add_space(12.0);
            ui.spinner();
            return;
        };
        let colors = Palette::get(ui);
        let busy = state["busy"].is_string();
        ui.push_id("agents_page", |ui| {
            feedback(ui, &state);
            let agents: Vec<Value> = state["agents"].as_array().cloned().unwrap_or_default().into_iter().filter(shown).collect();
            line(ui, 30.0, |ui| {
                ui.label(RichText::new(format!("这台电脑上有 {} 个 Agent", agents.len())).weak().size(13.0));
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if panel::device_action(ui, Icon::Agent, "全部接入", ActionTone::Primary, !busy && !agents.is_empty()).clicked() {
                        send = Some(json!({ "type": "setup" }));
                    }
                    if panel::link_action(ui, "刷新", ActionTone::Secondary, !busy).clicked() {
                        send = Some(json!({ "type": "refresh" }));
                    }
                });
            });
            ui.add_space(4.0);
            panel::card(ui, false, |ui| {
                if agents.is_empty() {
                    ui.label(RichText::new("没有找到已知的 Agent").weak());
                }
                for (index, agent) in agents.iter().enumerate() {
                    if index > 0 {
                        divider(ui);
                    }
                    let mcp = agent["mcp"]["state"].as_str().unwrap_or("");
                    let ready = agent["ready"] == true;
                    let stale = agent["stale"] == true;
                    let id = agent["id"].clone();
                    line(ui, 40.0, |ui| {
                        panel::tile(ui, Icon::Agent, ready);
                        ui.label(RichText::new(agent["name"].as_str().unwrap_or("")).color(colors.ink).strong());
                        match (ready, stale, mcp) {
                            (true, _, _) => panel::chip(ui, "已接入", Tone::Success),
                            (_, true, _) => panel::chip(ui, "需要更新", Tone::Warning),
                            (_, _, "foreign") => panel::chip(ui, "已有同名的 MCP 服务", Tone::Warning),
                            (_, _, "invalid") => panel::chip(ui, "配置文件读不出", Tone::Warning),
                            _ => panel::chip(ui, "未接入", Tone::Neutral),
                        };
                        if mcp == "manual" {
                            panel::chip(ui, "MCP 需手动添加", Tone::Neutral);
                        }
                        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                            if ready {
                                if panel::link_action(ui, "移除", ActionTone::Destructive, !busy).clicked() {
                                    send = Some(json!({ "type": "remove", "id": id }));
                                }
                            } else {
                                let label = if stale { "更新" } else { "接入" };
                                if panel::device_action(ui, Icon::Agent, label, ActionTone::Primary, !busy).clicked() {
                                    send = Some(json!({ "type": "setup", "id": id }));
                                }
                            }
                        });
                    });
                }
            });

            ui.add_space(14.0);
            panel::section(ui, "其他 Agent");
            panel::card(ui, false, |ui| {
                let config = serde_json::to_string_pretty(&json!({ "mcpServers": state["config"]["mcpServers"] })).unwrap_or_default();
                line(ui, 36.0, |ui| {
                    ui.label(RichText::new("MCP 服务").color(colors.ink));
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        panel::copy_action(ui, "复制配置", &config, 13.0, colors.accent);
                    });
                });
                divider(ui);
                let shared = state["shared"]["state"].as_str().unwrap_or("");
                line(ui, 36.0, |ui| {
                    ui.label(RichText::new("通用 skill").color(colors.ink));
                    ui.label(RichText::new(state["shared"]["dir"].as_str().unwrap_or("")).weak().size(12.0));
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if shared == "ours" {
                            panel::chip(ui, "已安装", Tone::Success);
                        } else if panel::link_action(ui, if shared == "stale" { "更新" } else { "安装" }, ActionTone::Secondary, !busy && state["skill"] == true).clicked() {
                            send = Some(json!({ "type": "shared" }));
                        }
                    });
                });
                divider(ui);
                line(ui, 36.0, |ui| {
                    ui.label(RichText::new("让 AI 自己接入").color(colors.ink));
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        panel::copy_action(ui, "复制提示词", state["prompt"].as_str().unwrap_or(""), 13.0, colors.accent);
                    });
                });
            });

            ui.add_space(14.0);
            panel::section(ui, "Jev 增强");
            let jev = &state["jev"];
            let has_key = jev["key"].is_object();
            let on = jev["enabled"] == true;
            panel::card(ui, false, |ui| {
                line(ui, 40.0, |ui| {
                    if panel::toggle(ui, on, !busy && has_key, "Jev 增强").clicked() {
                        send = Some(json!({ "type": "jev", "op": if on { "off" } else { "on" } }));
                    }
                    ui.label(RichText::new("Jev 增强").color(colors.ink).strong());
                    let reason = match jev["reason"].as_str() {
                        Some("no-key") => "还没有 API key",
                        Some("off") => "已关闭",
                        Some("check-failed") => "key 没有通过检查",
                        Some("not-checked") => "还没检查 key",
                        _ => "",
                    };
                    if on {
                        panel::chip(ui, "已开启", Tone::Success);
                    } else {
                        panel::chip(ui, if reason.is_empty() { "未开启" } else { reason }, if jev["reason"] == "check-failed" { Tone::Warning } else { Tone::Neutral });
                    }
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if !jev["choice"].is_null() && panel::link_action(ui, "恢复默认", ActionTone::Secondary, !busy).clicked() {
                            send = Some(json!({ "type": "jev", "op": "auto" }));
                        }
                    });
                });
                divider(ui);
                line(ui, 36.0, |ui| {
                    ui.label(RichText::new("API key").color(colors.ink));
                    ui.label(RichText::new(key_source(jev)).weak().size(12.0));
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if jev["key"]["source"] == "file" && panel::link_action(ui, "删除", ActionTone::Destructive, !busy).clicked() {
                            send = Some(json!({ "type": "jev", "op": "clearKey" }));
                        }
                        if has_key && panel::link_action(ui, "检查", ActionTone::Secondary, !busy).clicked() {
                            send = Some(json!({ "type": "jev", "op": "test" }));
                        }
                    });
                });
                if jev["key"]["source"] != "env" {
                    line(ui, 40.0, |ui| {
                        panel::field(ui, &mut self.key, if has_key { "换一个 key" } else { "粘贴 Jev API key，只存在这台电脑上" }, 300.0, true, !busy);
                        let ready = !self.key.trim().is_empty();
                        if panel::device_action(ui, Icon::Check, "保存", ActionTone::Primary, !busy && ready).clicked() {
                            send = Some(json!({ "type": "jev", "op": "key", "key": self.key.trim() }));
                            self.key.clear();
                        }
                    });
                }
                if !has_key {
                    if let Some(env) = jev["help"]["env"].as_str() {
                        ui.add_space(2.0);
                        ui.label(RichText::new(format!("也可以设置环境变量：{env}")).weak().size(12.0));
                    }
                }
                ui.add_space(4.0);
                ui.label(RichText::new("开启后，按意图定位会把控件信息发给决策服务，截图定位会发送窗口截图。").weak().size(12.0));
            });
        });
        if let Some(message) = send {
            emit(json!({ "type": "panel-action", "tab": "agents", "data": message }));
        }
    }
}
