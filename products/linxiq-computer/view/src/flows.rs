//! The account's 做法库 (flows-window.js; flows.js): the flows the person allowed in — what each does, step by step,
//! and on which sites — the site memory the Agents keep, and the proposals waiting for the person. Removing a flow or
//! a site note here is the person's and takes effect at once (an Agent cannot operate linxiq's windows); a proposal is
//! answered on the web, signed in (this window approves nothing).
use crate::manage::{divider, feedback, line};
use crate::panel_style::{self as panel, ActionTone, Icon, Palette, Tone};
use crate::stream::emit;
use egui::{Align, Layout, RichText};
use serde_json::{json, Value};

#[derive(Default)]
pub struct Flows {
    state: Option<Value>,
    /// The flow whose removal waits for a second click.
    confirm: Option<String>,
}

impl Flows {
    pub fn line(&mut self, message: Value) {
        if message["type"] == "state" { self.state = Some(message); }
    }

    pub fn draw(&mut self, ui: &mut egui::Ui) {
        let Some(state) = self.state.clone() else {
            ui.add_space(12.0);
            ui.spinner();
            return;
        };
        let colors = Palette::get(ui);
        let busy = state["busy"].is_string();
        let mut send: Option<Value> = None;
        ui.push_id("flows_page", |ui| {
            feedback(ui, &state);
            let flows = state["flows"].as_array().cloned().unwrap_or_default();
            let sites = state["sites"].as_array().cloned().unwrap_or_default();
            let proposals = state["proposals"].as_array().cloned().unwrap_or_default();
            line(ui, 30.0, |ui| {
                ui.label(RichText::new(format!("{} 个流程 · 在你的灵栖电脑之间加密同步，服务器看不到", flows.len())).weak().size(13.0));
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if panel::link_action(ui, "刷新", ActionTone::Secondary, !busy).clicked() { send = Some(json!({ "type": "refresh" })); }
                });
            });
            ui.label(RichText::new("Agent 做完一件以后还要做的浏览器任务，可以把步骤存成流程，下次让浏览器自己一口气跑完，又快又稳；页面变了跑不通，Agent 接着做完再提议修好的。流程只在它写明的网站上动作，不能执行代码，也不存密码。进库要你在浏览器打开的网页「权限」里同意。").weak().size(12.0));

            if !proposals.is_empty() {
                panel::section(ui, &format!("待你确认（{}）· 在网页的「权限」里同意或拒绝", proposals.len()));
                panel::card(ui, true, |ui| {
                    for (index, proposal) in proposals.iter().enumerate() {
                        if index > 0 { divider(ui); }
                        let action = match proposal["kind"].as_str() { Some("remove") => "删除", Some("edit") => "修改", _ => "放进做法库" };
                        line(ui, 40.0, |ui| {
                            panel::tile(ui, Icon::Agent, true);
                            ui.vertical(|ui| {
                                ui.label(RichText::new(format!("{} 提议{action}", proposal["by"].as_str().unwrap_or("Agent"))).weak().size(12.0));
                                ui.label(RichText::new(proposal["name"].as_str().unwrap_or("")).color(colors.ink).strong());
                                if let Some(reason) = proposal["reason"].as_str().filter(|reason| !reason.is_empty()) {
                                    ui.label(RichText::new(format!("理由：{reason}")).weak().size(12.0));
                                }
                            });
                            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                if panel::device_action(ui, Icon::Browser, "在浏览器里确认", ActionTone::Primary, !busy).clicked() { send = Some(json!({ "type": "approvals" })); }
                            });
                        });
                    }
                });
            }

            panel::section(ui, "流程");
            panel::card(ui, false, |ui| {
                if flows.is_empty() {
                    line(ui, 32.0, |ui| { ui.label(RichText::new("还没有。让 Agent 做完一件常做的浏览器任务后说“把这个存成流程”，它会提议给你确认。").weak()); });
                }
                for (index, flow) in flows.iter().enumerate() {
                    if index > 0 { divider(ui); }
                    let id = flow["id"].as_str().unwrap_or("").to_string();
                    let version = flow["version"].as_u64().unwrap_or(0);
                    line(ui, 36.0, |ui| {
                        ui.label(RichText::new(flow["name"].as_str().unwrap_or("")).color(colors.ink).strong());
                        ui.label(RichText::new(format!("第 {version} 版")).weak().size(12.0));
                        for site in flow["sites"].as_array().cloned().unwrap_or_default() {
                            panel::chip(ui, site.as_str().unwrap_or(""), Tone::Neutral);
                        }
                        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                            if self.confirm.as_deref() == Some(id.as_str()) {
                                if panel::link_action(ui, "取消", ActionTone::Secondary, true).clicked() { self.confirm = None; }
                                if panel::link_action(ui, "确认删除", ActionTone::Destructive, !busy).clicked() {
                                    send = Some(json!({ "type": "remove", "id": id }));
                                    self.confirm = None;
                                }
                            } else if panel::link_action(ui, "删除", ActionTone::Destructive, !busy).clicked() {
                                self.confirm = Some(id.clone());
                            }
                        });
                    });
                    if let Some(description) = flow["description"].as_str().filter(|text| !text.is_empty()) {
                        ui.label(RichText::new(description).weak().size(12.0));
                    }
                    if let Some(guide) = flow["guide"].as_str().filter(|text| !text.is_empty()) {
                        ui.label(RichText::new(guide).size(12.0));
                    }
                    if let (Some(runs), Some(passed), Some(percent)) = (flow["stats"]["runs"].as_u64(), flow["stats"]["passed"].as_u64(), flow["stats"]["percent"].as_u64()) {
                        ui.label(RichText::new(format!("本版回放成功 {passed}/{runs} · {percent}%")).weak().size(12.0));
                    }
                    let params = flow["params"].as_array().cloned().unwrap_or_default();
                    if !params.is_empty() {
                        let names: Vec<String> = params.iter().map(|param| match param["description"].as_str() {
                            Some(about) if !about.is_empty() => format!("{}（{about}）", param["name"].as_str().unwrap_or("")),
                            _ => param["name"].as_str().unwrap_or("").to_string(),
                        }).collect();
                        ui.label(RichText::new(format!("每次填：{}", names.join("、"))).weak().size(12.0));
                    }
                    let steps = flow["steps"].as_array().cloned().unwrap_or_default();
                    if let Some(history) = flow["history"].as_array().filter(|versions| !versions.is_empty()) {
                        egui::CollapsingHeader::new("历史版本").id_salt(format!("flow_history_{id}")).show(ui, |ui| {
                            for version in history.iter().filter_map(|version| version.as_u64()) {
                                ui.horizontal(|ui| {
                                    ui.label(RichText::new(format!("第 {version} 版")).weak().size(12.0));
                                    if panel::link_action(ui, "申请恢复", ActionTone::Secondary, !busy).clicked() {
                                        send = Some(json!({ "type": "restore", "id": id, "version": version }));
                                    }
                                });
                            }
                        });
                    }
                    if steps.is_empty() { continue; }
                    let allowed = flow["allowedSteps"].as_array().cloned().unwrap_or_default();
                    let summary = if allowed.is_empty() { format!("{} 步", steps.len()) } else { format!("{} 步 · {} 步已授权", steps.len(), allowed.len()) };
                    egui::CollapsingHeader::new(RichText::new(summary).size(12.0)).id_salt(format!("flow_steps_{id}")).show(ui, |ui| {
                        for (number, step) in steps.iter().enumerate() {
                            let number = number + 1;
                            ui.label(RichText::new(format!("{number}. {}", step.as_str().unwrap_or(""))).size(12.0));
                            if allowed.iter().any(|value| value.as_u64() == Some(number as u64)) {
                                ui.horizontal(|ui| {
                                    panel::chip(ui, "本版本已授权", Tone::Neutral);
                                    if panel::link_action(ui, "收回授权", ActionTone::Destructive, !busy).clicked() {
                                        send = Some(json!({ "type": "revoke", "id": id, "version": version, "updatedAt": flow["updatedAt"], "step": number }));
                                    }
                                });
                            }
                        }
                    });
                }
            });

            panel::section(ui, "站点记忆 · Agent 记下的网站注意事项，不用你确认");
            panel::card(ui, false, |ui| {
                if sites.is_empty() {
                    line(ui, 32.0, |ui| { ui.label(RichText::new("还没有。Agent 在网站上学到要注意的事（比如登录要扫码、这个网站查机器人）会记在这里。").weak()); });
                }
                for (index, site) in sites.iter().enumerate() {
                    if index > 0 { divider(ui); }
                    let host = site["host"].as_str().unwrap_or("").to_string();
                    line(ui, 32.0, |ui| {
                        ui.label(RichText::new(&host).color(colors.ink).strong());
                        match site["pace"].as_str() {
                            Some("human") => { panel::chip(ui, "像真人一样操作", Tone::Warning); }
                            Some("fast") => { panel::chip(ui, "极速操作", Tone::Neutral); }
                            _ => {}
                        }
                        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                            if panel::link_action(ui, "全部删除", ActionTone::Destructive, !busy).clicked() { send = Some(json!({ "type": "forget", "host": host })); }
                        });
                    });
                    for note in site["notes"].as_array().cloned().unwrap_or_default() {
                        let note = note.as_str().unwrap_or("").to_string();
                        line(ui, 26.0, |ui| {
                            ui.label(RichText::new(format!("· {note}")).size(12.0));
                            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                if panel::link_action(ui, "删除", ActionTone::Secondary, !busy).clicked() { send = Some(json!({ "type": "forget", "host": host, "note": note })); }
                            });
                        });
                    }
                }
            });
        });
        if let Some(message) = send {
            emit(json!({ "type": "panel-action", "tab": "flows", "data": message }));
        }
    }
}
