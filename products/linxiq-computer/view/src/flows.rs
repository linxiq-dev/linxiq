//! The account's 做法库 (flows-window.js; flows.js): the flows the person allowed in — what each does, step by step,
//! and on which sites — the site memory the Agents keep, and the proposals waiting for the person. Removing a flow or
//! a site note here is the person's and takes effect at once (an Agent cannot operate linxiq's windows); a proposal is
//! answered on the web, signed in (this window approves nothing).
use crate::manage::{divider, feedback};
use crate::panel_style::{self as panel, ActionTone, Icon, Palette, Tone};
use crate::stream::emit;
use egui::RichText;
use serde_json::{json, Value};

#[derive(Default)]
pub struct Flows {
    state: Option<Value>,
    /// The confirmation belongs to the visible item and is invalidated by a version change.
    confirm: Option<String>,
    filter: String,
}

impl Flows {
    pub fn line(&mut self, message: Value) {
        if message["type"] == "state" {
            if self.state.as_ref().is_some_and(|old| old["flows"] != message["flows"] || old["sites"] != message["sites"]) {
                self.confirm = None;
            }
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
        let mut send: Option<Value> = None;
        ui.push_id("flows_page", |ui| {
            feedback(ui, &state);
            let flows = state["flows"].as_array().cloned().unwrap_or_default();
            let sites = state["sites"].as_array().cloned().unwrap_or_default();
            let proposals = state["proposals"].as_array().cloned().unwrap_or_default();
            ui.horizontal_wrapped(|ui| {
                ui.label(RichText::new(format!("已保存 {} 个做法", flows.len())).strong().size(15.0));
                if panel::link_action(ui, "刷新", ActionTone::Secondary, !busy).clicked() {
                    send = Some(json!({ "type": "refresh" }));
                }
                if panel::link_action(ui, "打开网页权限", ActionTone::Secondary, !busy).clicked() {
                    send = Some(json!({ "type": "approvals" }));
                }
            });
            ui.add_space(6.0);
            panel::card(ui, false, |ui| {
                ui.label(RichText::new("如何保存和复用").strong().size(14.0));
                ui.label("1. 请 Agent 完成浏览器任务，再对它说「把这个存成流程」。");
                ui.label("2. 在网页权限中心核对网站和步骤，同意后出现在这里。");
                ui.label("3. 下次告诉 Agent 要用的做法名称和参数，按已授权的范围运行。");
                ui.label(RichText::new("做法仅适用于列出的网站，不保存密码。在账号内加密同步，删除也会同步。").color(colors.muted).size(13.0));
            });

            if !proposals.is_empty() {
                panel::section(ui, &format!("待你确认（{}）· 在网页的「权限」里同意或拒绝", proposals.len()));
                panel::card(ui, true, |ui| {
                    for (index, proposal) in proposals.iter().enumerate() {
                        if index > 0 { divider(ui); }
                        let action = match proposal["kind"].as_str() { Some("remove") => "删除", Some("edit") => "修改", _ => "放进做法库" };
                        ui.label(RichText::new(proposal["name"].as_str().unwrap_or("待确认的做法")).color(colors.ink).strong().size(15.0));
                        ui.horizontal_wrapped(|ui| {
                            ui.label(format!("{} 提议{action}", proposal["by"].as_str().unwrap_or("Agent")));
                            if panel::device_action(ui, Icon::Browser, "在浏览器里确认", ActionTone::Primary, !busy).clicked() {
                                send = Some(json!({ "type": "approvals" }));
                            }
                        });
                        if let Some(reason) = proposal["reason"].as_str().filter(|reason| !reason.is_empty()) {
                            ui.label(RichText::new(format!("理由：{reason}")).size(14.0));
                        }
                    }
                });
            }

            panel::section(ui, "我的做法");
            if flows.len() > 1 {
                panel::field(ui, &mut self.filter, "按做法名称或网站筛选", ui.available_width(), false, true);
            } else {
                self.filter.clear();
            }
            let query = self.filter.trim().to_lowercase();
            panel::card(ui, false, |ui| {
                if flows.is_empty() {
                    ui.label(RichText::new("还没有保存的做法。先请 Agent 提议一个你常用的浏览器流程。").color(colors.muted).size(14.0));
                }
                let mut count = 0;
                for flow in &flows {
                    let name = flow["name"].as_str().unwrap_or("未命名做法");
                    let sites = flow["sites"].as_array().cloned().unwrap_or_default();
                    if !query.is_empty() && !name.to_lowercase().contains(&query) &&
                        !sites.iter().any(|site| site.as_str().is_some_and(|value| value.to_lowercase().contains(&query))) {
                        continue;
                    }
                    if count > 0 { divider(ui); }
                    count += 1;
                    let id = flow["id"].as_str().unwrap_or("").to_string();
                    let version = flow["version"].as_u64().unwrap_or(0);
                    let key = format!("flow:{id}:{version}:{}", flow["updatedAt"]);
                    ui.horizontal_wrapped(|ui| {
                        ui.label(RichText::new(name).color(colors.ink).strong().size(16.0));
                        ui.label(RichText::new(format!("第 {version} 版")).weak().size(13.0));
                        if self.confirm.as_ref() != Some(&key) && panel::link_action(ui, "删除", ActionTone::Destructive, !busy).clicked() {
                            self.confirm = Some(key.clone());
                        }
                    });
                    if self.confirm.as_ref() == Some(&key) {
                        ui.colored_label(colors.warning, format!("删除「{name}」将同步到账号里的其他电脑。"));
                        ui.horizontal_wrapped(|ui| {
                            if panel::link_action(ui, "取消", ActionTone::Secondary, true).clicked() { self.confirm = None; }
                            if panel::link_action(ui, "确认删除", ActionTone::Destructive, !busy).clicked() {
                                send = Some(json!({ "type": "remove", "id": id }));
                                self.confirm = None;
                            }
                        });
                    }
                    if !sites.is_empty() {
                        ui.horizontal_wrapped(|ui| {
                            ui.label("适用网站");
                            for site in sites { panel::chip(ui, site.as_str().unwrap_or(""), Tone::Neutral); }
                        });
                    }
                    if let Some(description) = flow["description"].as_str().filter(|text| !text.is_empty()) {
                        ui.label(RichText::new(description).color(colors.ink).size(14.0));
                    }
                    if let Some(guide) = flow["guide"].as_str().filter(|text| !text.is_empty()) {
                        ui.label(RichText::new(guide).size(14.0));
                    }
                    if let (Some(runs), Some(passed), Some(percent)) = (flow["stats"]["runs"].as_u64(), flow["stats"]["passed"].as_u64(), flow["stats"]["percent"].as_u64()) {
                        ui.label(RichText::new(format!("本版回放成功 {passed}/{runs} · {percent}%")).weak().size(13.0));
                    }
                    let params = flow["params"].as_array().cloned().unwrap_or_default();
                    if !params.is_empty() {
                        let names: Vec<String> = params.iter().map(|param| match param["description"].as_str() {
                            Some(about) if !about.is_empty() => format!("{}（{about}）", param["name"].as_str().unwrap_or("")),
                            _ => param["name"].as_str().unwrap_or("").to_string(),
                        }).collect();
                        ui.label(RichText::new(format!("每次填：{}", names.join("、"))).weak().size(13.0));
                    }
                    let steps = flow["steps"].as_array().cloned().unwrap_or_default();
                    if let Some(history) = flow["history"].as_array().filter(|versions| !versions.is_empty()) {
                        egui::CollapsingHeader::new("历史版本").id_salt(format!("flow_history_{id}")).show(ui, |ui| {
                            for version in history.iter().filter_map(|version| version.as_u64()) {
                                ui.horizontal(|ui| {
                                    ui.label(RichText::new(format!("第 {version} 版")).weak().size(13.0));
                                    if panel::link_action(ui, "恢复为新版", ActionTone::Secondary, !busy).clicked() {
                                        send = Some(json!({ "type": "restore", "id": id, "version": version, "updatedAt": flow["updatedAt"] }));
                                    }
                                });
                            }
                        });
                    }
                    if steps.is_empty() { continue; }
                    let allowed = flow["allowedSteps"].as_array().cloned().unwrap_or_default();
                    let summary = if allowed.is_empty() { format!("{} 步", steps.len()) } else { format!("{} 步 · {} 步已授权", steps.len(), allowed.len()) };
                    egui::CollapsingHeader::new(RichText::new(summary).size(13.0)).id_salt(format!("flow_steps_{id}")).show(ui, |ui| {
                        for (number, step) in steps.iter().enumerate() {
                            let number = number + 1;
                            ui.label(RichText::new(format!("{number}. {}", step.as_str().unwrap_or(""))).size(13.0));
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
                if !flows.is_empty() && count == 0 {
                    ui.weak("没有匹配的做法，请换一个名称或网站。");
                }
            });

            panel::section(ui, "站点记忆");
            ui.weak("Agent 自动记录的网站注意事项，不会因此获得新的操作权限。");
            panel::card(ui, false, |ui| {
                if sites.is_empty() {
                    ui.weak("还没有站点记忆。登录需要扫码等注意事项会显示在这里。");
                }
                for (index, site) in sites.iter().enumerate() {
                    if index > 0 { divider(ui); }
                    let host = site["host"].as_str().unwrap_or("").to_string();
                    let key = format!("site:{host}");
                    ui.horizontal_wrapped(|ui| {
                        ui.label(RichText::new(&host).color(colors.ink).strong());
                        match site["pace"].as_str() {
                            Some("human") => { panel::chip(ui, "像真人一样操作", Tone::Warning); }
                            Some("fast") => { panel::chip(ui, "极速操作", Tone::Neutral); }
                            _ => {}
                        }
                        if self.confirm.as_ref() == Some(&key) {
                            if panel::link_action(ui, "取消", ActionTone::Secondary, true).clicked() { self.confirm = None; }
                            if panel::link_action(ui, "确认删除该站全部记忆", ActionTone::Destructive, !busy).clicked() {
                                send = Some(json!({ "type": "forget", "host": host }));
                                self.confirm = None;
                            }
                        } else if panel::link_action(ui, "全部删除", ActionTone::Destructive, !busy).clicked() {
                            self.confirm = Some(key.clone());
                        }
                    });
                    for note in site["notes"].as_array().cloned().unwrap_or_default() {
                        let note = note.as_str().unwrap_or("").to_string();
                        ui.horizontal_wrapped(|ui| {
                            ui.label(RichText::new(format!("· {note}")).size(14.0));
                            if panel::link_action(ui, "删除此条", ActionTone::Secondary, !busy).clicked() { send = Some(json!({ "type": "forget", "host": host, "note": note })); }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_changed_flow_cannot_inherit_the_delete_prompt() {
        let mut page = Flows::default();
        page.line(json!({"type":"state", "flows":[{"name":"整理月报","version":1}]}));
        page.confirm = Some("flow:old".to_owned());
        page.line(json!({"type":"state", "flows":[{"name":"整理月报","version":2}]}));
        assert!(page.confirm.is_none());
    }
}
