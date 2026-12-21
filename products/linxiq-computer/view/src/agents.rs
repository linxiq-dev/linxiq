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
    policy: Option<Value>,
    policy_device: Option<String>,
    policy_revision: Option<String>,
    /// A Jev API key being typed (never shown back: the page only says where the key comes from).
    key: String,
    /// The proxy address being typed, and whether 指定 was picked before one was saved.
    proxy: String,
    custom: bool,
}

/// An Agent worth a row: found on this computer, or linxiq is (still) in it.
fn shown(agent: &Value) -> bool {
    agent["detected"] == true
        || !matches!(agent["mcp"]["state"].as_str(), Some("missing") | Some("manual"))
        || agent["skills"].as_array().is_some_and(|skills| skills.iter().any(|skill| skill["state"] != "missing"))
}

fn dispatch_status(programs: &Value, agent: &Value) -> String {
    let Some(rows) = programs.as_array() else {
        return "暂未核对可用程序，请登录并联网后刷新。".into();
    };
    let program = rows.iter().find(|item| item["id"].is_string() && item["id"] == agent["id"]);
    if let Some(reason) = program.and_then(|item| item["reason"].as_str()).filter(|text| !text.is_empty()) {
        return reason.to_owned();
    }
    match program {
        Some(item) if item["full"] == true && item["folder"] == true => "可按需启动 · 支持只读、限工作区或完全访问".into(),
        Some(item) if item["full"] == true => "可按需启动 · 支持只读或完全访问".into(),
        Some(item) if item["folder"] == true => "可按需启动 · 支持只读或限工作区".into(),
        Some(_) => "可按需启动 · 当前仅支持只读".into(),
        None => "暂未检测到可启动的程序。请确认已安装并刷新列表。".into(),
    }
}

/// The proxy the Jev requests take, in words.
fn proxy_text(proxy: &Value) -> String {
    let url = proxy["url"].as_str();
    match (proxy["mode"].as_str(), url) {
        (Some("none"), _) => "不使用代理，直接连接决策服务".into(),
        (Some("custom"), Some(url)) => format!("经 {url} 连接决策服务"),
        (Some("custom"), None) => "指定的地址无效，直接连接".into(),
        (_, Some(url)) => {
            let source = proxy["source"].as_str().unwrap_or("");
            let from = match source {
                "windows" => "Windows 代理设置".to_string(),
                "macos" => "macOS 代理设置".to_string(),
                _ => source.strip_prefix("env:").map(|name| format!("环境变量 {name}")).unwrap_or_default(),
            };
            format!("系统代理 {url}（{from}）")
        }
        _ => "系统没有设置代理，直接连接".into(),
    }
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
            // A saved address shows in its field.
            if let Some(url) = message["jev"]["proxy"]["url"].as_str().filter(|_| message["jev"]["proxy"]["mode"] == "custom") {
                if self.proxy.trim().is_empty() {
                    self.proxy = url.to_owned();
                }
            }
            let sharing = &message["sharing"];
            let device = sharing["device"].as_str().map(str::to_owned);
            let revision = sharing["revision"].as_str().map(str::to_owned);
            if device != self.policy_device || revision != self.policy_revision || self.policy.is_none() {
                self.policy_device = device;
                self.policy_revision = revision;
                self.policy = self.policy_device.as_ref().map(|_| {
                    if sharing["policy"].is_object() { sharing["policy"].clone() }
                    else { json!({"remote": true, "company": true, "access": "full", "programs": {}}) }
                });
            }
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
            // Just signed in here for the first time: this comes next, and may be left for later.
            if state["welcome"] == true {
                line(ui, 44.0, |ui| {
                    ui.vertical(|ui| {
                        ui.label(RichText::new("登录好了。让这台电脑上的 AI 也用上灵栖").color(colors.ink).strong().size(15.0));
                        ui.label(RichText::new("接入以后，你在它们的对话里就能说“去某台电脑上做什么”").weak().size(12.0));
                    });
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if panel::link_action(ui, "先不用", ActionTone::Secondary, !busy).clicked() {
                            send = Some(json!({ "type": "later" }));
                        }
                    });
                });
                ui.add_space(6.0);
            }
            if let Some(policy) = &mut self.policy {
                panel::section(ui, "这台电脑上的 Agent");
                panel::card(ui, false, |ui| {
                    let mut remote = policy["remote"].as_bool().unwrap_or(false);
                    let mut companies = policy["company"].as_bool().unwrap_or(false);
                    ui.checkbox(&mut remote, "允许本人其他设备调用");
                    ui.checkbox(&mut companies, "允许本人创建的公司使用");
                    policy["remote"] = json!(remote);
                    policy["company"] = json!(companies);
                    ui.horizontal_wrapped(|ui| {
                        ui.label("默认权限");
                        for (id, label) in [("full","完全访问"), ("folder","限工作区"), ("read","只读")] {
                            if ui.selectable_label(policy["access"] == id, label).clicked() { policy["access"] = json!(id); }
                        }
                    });
                    if policy["access"] == "full" || policy["programs"].as_object().is_some_and(|v| v.values().any(|a| a == "full")) {
                        ui.weak("完全访问可运行命令、联网及修改目录外的文件。已接入的微信和定时任务沿用员工权限。");
                    }
                    ui.weak("接入时会一并保存这里的设置。以后接入的程序自动沿用，随时可以修改。");
                    if companies {
                        if state["sharing"]["policy"]["company"] != true {
                            ui.weak("启用后，自己公司现有的员工和近 30 天内授权到期的员工，会在允许范围内继续工作，直到你停用或收回。");
                        }
                        if let Some(root) = state["workspace"].as_str() {
                            ui.label(format!("公司目录 · {root}"));
                            ui.weak("每家公司各用一个文件夹，员工工作区放在公司目录下。");
                            if panel::link_action(ui, "选择其他文件夹", ActionTone::Secondary, !busy).clicked() {
                                send = Some(json!({"type":"companyRoot"}));
                            }
                        }
                    }
                    let changed = *policy != state["sharing"]["policy"];
                    ui.horizontal_wrapped(|ui| {
                        let label = if state["sharing"]["policy"].is_null() { "启用这些设置" } else { "保存设置" };
                        if panel::link_action(ui, label, ActionTone::Primary, changed && !busy).clicked() {
                            send = Some(json!({"type":"sharing","policy":policy}));
                        }
                        ui.weak(if !changed { "当前设置已生效" } else if busy { "正在处理" } else { "尚未保存" });
                    });
                });
                ui.add_space(10.0);
            } else {
                ui.weak("登录并联网后可设置其他设备和公司如何使用本机 Agent。");
            }
            let settings_to_save = self.policy.clone().filter(|p| *p != state["sharing"]["policy"]);
            let agents: Vec<Value> = state["agents"].as_array().cloned().unwrap_or_default().into_iter().filter(shown).collect();
            line(ui, 30.0, |ui| {
                let ready = agents.iter().filter(|agent| agent["state"] == "ready").count();
                ui.label(RichText::new(format!("发现 {} 个 Agent · 工具已接入 {ready} 个", agents.len())).weak().size(13.0));
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if panel::device_action(ui, Icon::Agent, "全部接入", ActionTone::Primary, !busy && ready < agents.len()).clicked() {
                        send = Some(json!({ "type": "setup", "policy": settings_to_save }));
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
                    // Set up is both: the MCP server, and the skill that tells it how (agent-setup.js).
                    let how = agent["state"].as_str().unwrap_or("none");
                    let ready = how == "ready";
                    let lacks = |part: &str| agent["lacks"].as_array().is_some_and(|parts| parts.iter().any(|one| one == part));
                    let by_hand = agent["config"].is_object();
                    let id = agent["id"].clone();
                    line(ui, 40.0, |ui| {
                        panel::tile(ui, Icon::Agent, ready);
                        ui.label(RichText::new(agent["name"].as_str().unwrap_or("")).color(colors.ink).strong());
                        let plugin_backed = agent["plugin"] == true;
                        match how {
                            "ready" => panel::chip(ui, if plugin_backed { "插件已就绪" } else { "已接入" }, Tone::Success),
                            "disabled" => panel::chip(ui, "插件已停用", Tone::Neutral),
                            "partial" => panel::chip(ui, if plugin_backed {
                                match agent["pluginState"].as_str() {
                                    Some("account_unconfigured") | Some("account_needs_login") => "待配置账号",
                                    Some("upgrade_required") => "插件需升级",
                                    Some("integrity_failed") | Some("untrusted") | Some("invalid_policy") => "校验未通过",
                                    _ => "待配置插件",
                                }
                            } else if lacks("mcp") { "还差 MCP" } else { "还差技能" }, Tone::Warning),
                            "stale" => panel::chip(ui, "需要更新", Tone::Warning),
                            "foreign" => panel::chip(ui, "里面有同名的别的东西", Tone::Warning),
                            "invalid" => panel::chip(ui, "它的设置读不出来", Tone::Warning),
                            _ => panel::chip(ui, "未接入", Tone::Neutral),
                        };
                        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                            if plugin_backed {
                                ui.weak("由插件中心管理");
                            } else if ready {
                                if panel::link_action(ui, "移除", ActionTone::Destructive, !busy).clicked() {
                                    send = Some(json!({ "type": "remove", "id": id }));
                                }
                            } else if by_hand && !lacks("skill") {
                                // linxiq does not know where its settings are: the person pastes this in.
                                let config = serde_json::to_string_pretty(&json!({ "mcpServers": agent["config"] })).unwrap_or_default();
                                panel::copy_action(ui, "复制 MCP 配置", &config, 13.0, colors.accent);
                            } else {
                                let label = match how { "stale" => "更新", "partial" => "补齐", _ => "接入" };
                                if panel::device_action(ui, Icon::Agent, label, ActionTone::Primary, !busy).clicked() {
                                    send = Some(json!({ "type": "setup", "id": id, "policy": settings_to_save }));
                                }
                            }
                        });
                    });
                    ui.label(RichText::new(dispatch_status(&state["dispatch"], agent)).color(colors.muted).size(13.0));
                    if let (Some(policy), Some(key), Some(program)) = (self.policy.as_mut(), id.as_str(), state["dispatch"].as_array().and_then(|rows| rows.iter().find(|p| p["id"] == id))) {
                        ui.horizontal_wrapped(|ui| {
                            ui.weak("单独设置");
                            for (level, label) in [("inherit", "继承默认"), ("full", "完全访问"), ("folder", "限工作区"), ("read", "只读"), ("off", "停用")] {
                                if (level == "full" && program["full"] != true) || (level == "folder" && program["folder"] != true) { continue; }
                                if ui.selectable_label(policy["programs"][key].as_str().unwrap_or("inherit") == level, label).clicked() {
                                    if level == "inherit" { if let Some(p) = policy["programs"].as_object_mut() { p.remove(key); } }
                                    else { policy["programs"][key] = json!(level); }
                                }
                            }
                        });
                    }
                }
            });

            let allowed = state["allowed"].as_array().cloned().unwrap_or_default();
            if !allowed.is_empty() {
                ui.add_space(14.0);
                panel::section(ui, "不用逐步问你的 Agent");
                panel::card(ui, false, |ui| {
                    for (index, item) in allowed.iter().enumerate() {
                        if index > 0 {
                            divider(ui);
                        }
                        line(ui, 36.0, |ui| {
                            ui.label(RichText::new(item["name"].as_str().or(item["agent"].as_str()).unwrap_or("")).color(colors.ink));
                            ui.label(RichText::new("被派活时可以自己运行命令").weak().size(12.0));
                            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                if panel::link_action(ui, "收回", ActionTone::Destructive, !busy).clicked() {
                                    send = Some(json!({ "type": "disallow", "agent": item["agent"] }));
                                }
                            });
                        });
                    }
                });
            }

            ui.add_space(14.0);
            panel::section(ui, "不在上面的 Agent");
            panel::card(ui, false, |ui| {
                line(ui, 40.0, |ui| {
                    ui.label(RichText::new("让它自己接入").color(colors.ink));
                    ui.label(RichText::new("把这段话发给它就行").weak().size(12.0));
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        panel::copy_action(ui, "复制这段话", state["prompt"].as_str().unwrap_or(""), 13.0, colors.accent);
                    });
                });
                divider(ui);
                let shared = state["shared"]["state"].as_str().unwrap_or("");
                let config = serde_json::to_string_pretty(&json!({ "mcpServers": state["config"]["mcpServers"] })).unwrap_or_default();
                line(ui, 40.0, |ui| {
                    ui.label(RichText::new("自己动手装").color(colors.ink));
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if shared == "ours" {
                            panel::chip(ui, "技能已装好", Tone::Success).on_hover_text(state["shared"]["dir"].as_str().unwrap_or(""));
                        } else if panel::link_action(ui, if shared == "stale" { "更新技能" } else { "安装技能" }, ActionTone::Secondary, !busy && state["skill"] == true).clicked() {
                            send = Some(json!({ "type": "shared" }));
                        }
                        panel::copy_action(ui, "复制 MCP 配置", &config, 13.0, colors.accent);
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
                        Some("check-failed") => match jev["check"]["failure"].as_str() {
                            Some("region") => "地区被拒，需要代理",
                            Some("key") => "key 无效或没有权限",
                            Some("network") => "连不上决策服务",
                            _ => "检查没有通过",
                        },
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
                if jev["reason"] == "check-failed" {
                    let hint = match jev["check"]["failure"].as_str() {
                        Some("region") => "决策服务拒绝了这个地区（HTTP 451），请在下面的“代理”里换一个能访问海外的。".to_string(),
                        Some("key") => "决策服务不接受这个 key，换一个再保存。".to_string(),
                        Some("network") => "连不上决策服务，检查网络或代理。".to_string(),
                        _ => format!("检查没有通过：{}", jev["check"]["error"].as_str().unwrap_or("")),
                    };
                    ui.label(RichText::new(hint).color(colors.warning).size(12.0));
                    ui.add_space(4.0);
                }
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
                divider(ui);
                let mode = jev["proxy"]["mode"].as_str().unwrap_or("system");
                let picked = if self.custom || mode == "custom" { 2 } else if mode == "none" { 1 } else { 0 };
                line(ui, 44.0, |ui| {
                    ui.label(RichText::new("代理").color(colors.ink));
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        match crate::desktop::segmented(ui, &["跟随系统", "不使用", "指定"], picked, !busy) {
                            Some(0) => {
                                self.custom = false;
                                send = Some(json!({ "type": "jev", "op": "proxy", "mode": "system" }));
                            }
                            Some(1) => {
                                self.custom = false;
                                send = Some(json!({ "type": "jev", "op": "proxy", "mode": "none" }));
                            }
                            Some(_) => {
                                self.custom = true;
                                self.proxy = jev["proxy"]["url"].as_str().unwrap_or("").to_owned();
                            }
                            None => {}
                        }
                    });
                });
                ui.label(RichText::new(if picked == 2 && mode != "custom" { "填写代理地址后保存".to_string() } else { proxy_text(&jev["proxy"]) }).weak().size(12.0));
                if picked == 2 {
                    line(ui, 40.0, |ui| {
                        panel::field(ui, &mut self.proxy, "http://127.0.0.1:7890", 300.0, false, !busy);
                        let ready = !self.proxy.trim().is_empty() && jev["proxy"]["url"].as_str() != Some(self.proxy.trim());
                        if panel::device_action(ui, Icon::Check, "保存", ActionTone::Primary, !busy && ready).clicked() {
                            send = Some(json!({ "type": "jev", "op": "proxy", "mode": "custom", "url": self.proxy.trim() }));
                        }
                    });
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

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn company_dispatch_is_distinct_from_tool_setup() {
        let installed = json!({"id":"editor", "state":"ready"});
        let unavailable = json!([{"id":"muse","reason":"请先登录 Muse"}]);
        assert_eq!(dispatch_status(&unavailable, &json!({"id":"muse"})), "请先登录 Muse");
        let programs = json!([{"id":"writer", "full":true, "folder":false}]);
        assert!(dispatch_status(&programs, &installed).contains("暂未检测到"));
        assert!(dispatch_status(&Value::Null, &installed).contains("暂未核对"));
        assert!(dispatch_status(&programs, &json!({"id":"writer","state":"none"})).contains("完全访问"));
        assert!(!dispatch_status(&json!([{"id":"editor","folder":true}]), &installed).contains("完全访问"));
    }
}
